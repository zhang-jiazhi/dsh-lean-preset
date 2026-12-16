import { ownSessionEvents } from './compaction-epoch.mjs?release=20261214-redteam3'
import { scanShell } from './write-guard.mjs?release=20261215-redteam4'

const executable = word => word?.split('/').at(-1)
const assignment = word => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word ?? '')
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])
const GIT_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix'])
const COMMIT_LONG_VALUE = new Set(['--message', '--file', '--template', '--reuse-message', '--reedit-message', '--author', '--date', '--trailer', '--fixup', '--squash', '--cleanup', '--pathspec-from-file'])
const COMMIT_SHORT_VALUE = new Set(['m', 'F', 't', 'C', 'c'])
const PUSH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec'])

function commandArgv(words) {
  let index = 0
  let envHooksOverride = false
  const envSplitScripts = []
  const checkHooksEnv = word => {
    if (/^(?:GIT_CONFIG_PARAMETERS|GIT_CONFIG_KEY_\d+)=.*core\.hookspath/is.test(word ?? '')) envHooksOverride = true
  }
  while (index < words.length) {
    const word = words[index]
    const cmd = executable(word)
    switch (cmd) {
      case 'command': case 'exec': case 'env': case 'builtin': case 'nohup': case 'time':
        index++
        while (index < words.length) {
          const opt = words[index]
          if (assignment(opt)) { checkHooksEnv(opt); index++; continue }
          if (cmd === 'env' && (opt === '-S' || opt === '--split-string')) {
            if (typeof words[index + 1] === 'string') envSplitScripts.push(words[index + 1])
            index += 2
            continue
          }
          if (cmd === 'env' && opt.startsWith('--split-string=')) {
            envSplitScripts.push(opt.slice('--split-string='.length))
            index++
            continue
          }
          if (cmd === 'env' && (opt === '-u' || opt === '-C' || opt === '--unset' || opt === '--chdir')) { index += 2; continue }
          if (cmd === 'exec' && opt === '-a') { index += 2; continue }
          if (/^(-p|-i|-l|-c|--ignore-environment|--)$/.test(opt)) { index++; continue }
          break
        }
        if (words[index] === '-v' || words[index] === '-V') return { argv: [], envHooksOverride, envSplitScripts }
        continue
      default:
        if (assignment(word)) {
          checkHooksEnv(word)
          index++
          continue
        }
        if (/^(?:!|\{|if|then|elif|else|while|until|do)$/.test(word)) { index++; continue }
        return { argv: words.slice(index), envHooksOverride, envSplitScripts }
    }
  }
  return { argv: [], envHooksOverride, envSplitScripts }
}

/** Extract unquoted/double-quoted backtick & `$(...)` substitutions, skipping `#` comments and quoted heredoc bodies. */
function extractShellSubstitutions(script) {
  const results = []
  let quote = null
  let atWordStart = true
  let i = 0
  while (i < script.length) {
    const ch = script[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      i++
      continue
    }
    if (ch === '\\') { i += 2; atWordStart = false; continue }
    if (quote === null && ch === '#' && atWordStart) {
      const nl = script.indexOf('\n', i)
      i = nl === -1 ? script.length : nl + 1
      atWordStart = true
      continue
    }
    if (quote === null && ch === '<' && script[i + 1] === '<' && script[i + 2] !== '<') {
      let j = i + 2
      const stripTabs = script[j] === '-'
      if (stripTabs) j++
      while (script[j] === ' ' || script[j] === '\t') j++
      let delim = ''
      let quotedDelim = false
      let dq = null
      while (j < script.length) {
        const c = script[j]
        if (dq !== null) {
          if (c === dq) dq = null
          else delim += c
          j++
          continue
        }
        if (c === "'" || c === '"') { quotedDelim = true; dq = c; j++; continue }
        if (c === '\\') { quotedDelim = true; delim += script[j + 1] ?? ''; j += 2; continue }
        if (/[\s;|&<>()]/.test(c)) break
        delim += c
        j++
      }
      const lineEnd = script.indexOf('\n', j)
      if (lineEnd === -1) { i = j; continue }
      // Inspect any remainder on the heredoc header line itself, then skip/scan body.
      const headerTail = script.slice(j, lineEnd)
      if (headerTail.trim()) results.push(...extractShellSubstitutions(headerTail))
      let pos = lineEnd + 1
      let bodyEnd = script.length
      let nextPos = script.length
      while (pos <= script.length) {
        const nl = script.indexOf('\n', pos)
        const line = nl === -1 ? script.slice(pos) : script.slice(pos, nl)
        const candidate = stripTabs ? line.replace(/^\t+/, '') : line
        if (candidate === delim) {
          bodyEnd = pos
          nextPos = nl === -1 ? script.length : nl + 1
          break
        }
        if (nl === -1) break
        pos = nl + 1
      }
      if (!quotedDelim) {
        const body = script.slice(lineEnd + 1, bodyEnd)
        // Unquoted heredocs expand backticks and $(...) in double-quote-like mode.
        results.push(...extractShellSubstitutions(`"${body.replace(/"/g, '\\"')}"`))
      }
      i = nextPos
      atWordStart = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = quote === ch ? null : (quote ?? ch)
      atWordStart = false
      i++
      continue
    }
    if (ch === '`') {
      let body = ''
      let j = i + 1
      while (j < script.length && script[j] !== '`') {
        if (script[j] === '\\' && j + 1 < script.length) { body += script[j + 1]; j += 2; continue }
        body += script[j++]
      }
      if (j < script.length) {
        if (body.trim()) results.push(body)
        i = j + 1
        atWordStart = false
        continue
      }
    }
    if (ch === '$' && script[i + 1] === '(' && script[i + 2] !== '(') {
      let depth = 1
      let j = i + 2
      let sq = null
      while (j < script.length && depth > 0) {
        const c = script[j]
        if (sq === "'") { if (c === "'") sq = null; j++; continue }
        if (c === '\\') { j += 2; continue }
        if (c === "'" || c === '"') { sq = sq === c ? null : (sq ?? c); j++; continue }
        if (sq === null) {
          if (c === '(') depth++
          else if (c === ')') depth--
        }
        j++
      }
      if (depth === 0) {
        const body = script.slice(i + 2, j - 1)
        if (body.trim()) results.push(body)
        i = j
        atWordStart = false
        continue
      }
    }
    atWordStart = quote === null && /[\s;|&()<>]/.test(ch)
    i++
  }
  return results
}

function shellCommandArg(args) {
  let seenC = false
  let pipefail = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      return seenC && typeof args[i + 1] === 'string' ? { script: args[i + 1], pipefail } : undefined
    }
    if (arg === '--rcfile' || arg === '--init-file') { i++; continue }
    if (arg.startsWith('--')) continue
    if (/^[+-][a-zA-Z]+$/.test(arg)) {
      const enable = arg[0] === '-'
      let consumesOptionArg = false
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j]
        if (enable && flag === 'c') seenC = true
        if (flag === 'o') {
          if (args[i + 1] === 'pipefail') pipefail = enable
          consumesOptionArg = true
        }
        if (flag === 'O') consumesOptionArg = true
      }
      if (consumesOptionArg) i++
      continue
    }
    if (arg.startsWith('-')) continue
    return seenC ? { script: arg, pipefail } : undefined
  }
  return undefined
}

function pipefailSetting(args, initial) {
  let result = initial
  for (let i = 1; i < args.length; i++) {
    if (args[i] === 'pipefail' && /^[+-][a-zA-Z]*o$/.test(args[i - 1])) result = args[i - 1][0] === '-'
  }
  return result
}

function gitSubcommand(args) {
  let i = 0
  let hooksPathOverride = false
  while (i < args.length && args[i].startsWith('-')) {
    const arg = args[i]
    if (arg === '--') { i++; break }
    const config = arg === '-c' || arg === '--config-env' ? args[i + 1]
      : arg.startsWith('-c') && arg.length > 2 ? arg.slice(2)
      : arg.startsWith('--config-env=') ? arg.slice('--config-env='.length) : undefined
    if (/^core\.hookspath(?:=|$)/i.test(config ?? '')) hooksPathOverride = true
    i += GIT_VALUE.has(arg) ? 2 : 1
  }
  return [args[i], args.slice(i + 1), hooksPathOverride]
}

function commitOptions(args) {
  let dryRun = false, noVerify = false, help = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (COMMIT_LONG_VALUE.has(arg)) { i++; continue }
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--no-dry-run') dryRun = false
    if (/^--no-ver(?:i(?:f(?:y)?)?)?$/.test(arg)) noVerify = true
    if (arg === '-h' || arg === '--help') help = true
    if (/^-[^-]/.test(arg)) {
      for (let j = 1; j < arg.length; j++) {
        if (arg[j] === 'n') noVerify = true
        if (COMMIT_SHORT_VALUE.has(arg[j])) {
          if (j === arg.length - 1) i++
          break
        }
        if (arg[j] === 'u' || arg[j] === 'S') break // optional attached value
      }
    }
  }
  return { dryRun, noVerify, help }
}

function protectedForceTargets(args) {
  let force = false, implicitDestination = false, remoteOption = false, dryRun = false
  const operands = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { operands.push(...args.slice(i + 1)); break }
    if (PUSH_VALUE.has(arg)) { i++; continue }
    if (arg === '--repo') { remoteOption = true; i++; continue }
    if (arg.startsWith('--repo=')) { remoteOption = true; continue }
    if (arg === '--dry-run' || arg === '-n') dryRun = true
    else if (arg === '--no-dry-run') dryRun = false
    if (/^--force(?:-with-lease(?:=.*)?)?$/.test(arg)) force = true
    else if (arg === '--no-force' || arg === '--no-force-with-lease') force = false
    else if (/^-[^-]/.test(arg)) {
      for (let j = 1; j < arg.length; j++) {
        if (arg[j] === 'o') { if (j === arg.length - 1) i++; break }
        if (arg[j] === 'f') force = true
        if (arg[j] === 'n') dryRun = true
      }
    }
    if (arg === '--mirror') { force = true; implicitDestination = true }
    if (arg === '--all' || arg === '--branches') implicitDestination = true
    if (!arg.startsWith('-')) operands.push(arg)
  }
  const refs = operands.slice(remoteOption ? 0 : 1)
  if (dryRun) return []
  if (force && (refs.length === 0 || implicitDestination)) return [null]
  return refs.flatMap(ref => {
    if (!force && !ref.startsWith('+')) return []
    const destination = ref.replace(/^\+/, '').split(':').at(-1)
    const branch = /^(?:refs\/heads\/)?(main|master)$/.exec(destination)?.[1]
    if (branch) return [branch]
    return destination === '' || /[*?$`]/.test(destination) || /^(?:HEAD|@)$/.test(destination) ? [null] : []
  })
}

export function latestHumanText(session) {
  try {
    const events = ownSessionEvents(session)
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      // Don't reuse consent from a prior completed turn, a fork seed, a child
      // prompt or a generated note. A follow-up needs its own explicit request.
      if (event?.type === 'turn/end') break
      if (event?.type !== 'user/message' || !['user', 'human'].includes(event.data?.source?.kind)) continue
      const content = event.data.content
      return typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : ''
    }
  } catch { /* No trustworthy consent evidence. */ }
  return ''
}

const ACTION_WORD = {
  commit: '(?:提交|\\bcommit\\b)',
  reset: '(?:重置|\\breset\\b)',
  push: '(?:强推|推送|\\bpush\\b)',
  discard: '(?:丢弃|放弃|清理|还原|\\bclean\\b|\\brestore\\b|\\bcheckout\\b)',
  branchDelete: '(?:删(?:除)?分支|\\bbranch\\s+-D\\b|\\bdelete\\s+branch\\b)',
}
const NEGATION = Object.fromEntries(Object.entries(ACTION_WORD).map(([sub, word]) => [sub, new RegExp(
  `(?:不要|不必|不用|无需|(?<![特分类区性个级])别(?!忘[了记]?|人|的|处)|禁止|不允许|不能|不得|不应|不需要|不想)[^，,。；;\\n]{0,12}${word}|不\\s*${word}|\\b(?:do not|don['’]t|never|must not|without|no)\\s+(?:run(?:ning)?\\s+|git\\s+|force[- ]|making\\s+)*${word}`, 'i')]))
const PARTIAL_COMMIT_EXCLUSION = /^(?!.*(?:任何|所有|全部|一切)).*(?:不用|不要|无需|(?<![特分类区性个级])别(?!忘[了记]?|人|的|处))\s*提交[^，,。；;\n]{1,16}(?:文件|目录|测试|日志|配置|缓存|lock|tmp)/i
const NON_GIT_SUBMIT = /提交\s*(?:一下|一个|这份|这个|该)?\s*(?:表单|表格|issue|pr\s*评论|\b(?:pr|pull\s*request|mr)\b|评论|工单|审批|申请|问卷|工时|日报|周报|反馈|订单|资料|材料|附件|报告|问题|bug\s*单)/i
const DIAGNOSTIC_CLAUSE = /(?:哪些|什么|为什么|为何|是否|有没有|吗|呢|怎么|怎样|如何|多少|多久|^(?:这是日志|日志如下|报错如下|错误如下)|\b(?:what|which|why|whether|how|where|who)\b|^(?:did|does|do|is|are|was|were|has|have|had)\b)/i
const DEFER_OR_COMPLAINT = /(?:等我|待我|先别|如果|要是|假如|你\s*(?:刚才|刚刚|已经|怎么)|(?:刚才|刚刚)\s*(?:直接|已经)\s*(?:提交|推|删|重置|清理|还原)|没经过(?:我|用户)|\b(?:wait for my|before you (?:commit|push|reset|delete)|if we (?:commit|push)|why did you)\b)/i

/** 只保留可执行请求的分句：问句、等待确认/假设/事后指责、诊断/排查请求、“请确认/核实/检查/查看…”本身不是授权。 */
function actionableClauses(text) {
  return (text.match(/[^，,。；;！!？?\n]+[？?]?/g) ?? []).map(clause => clause.trim()).filter(Boolean).filter(clause => {
    // 问句（例如“提交这些修改？”）绝不视为授权。
    if (/[？?]$/.test(clause)) return false
    if (DIAGNOSTIC_CLAUSE.test(clause)) return false
    if (DEFER_OR_COMPLAINT.test(clause)) return false
    // 裸“确认/同意…”属于明确确认；带“请/帮我”的“请确认…”或“核实/检查/查看…”仍视为核实请求。
    if (/^(?:(?:请|帮我|帮忙)\s*确认|(?:请|帮我|帮忙)?\s*(?:核实|检查|查看))\s*(?!后|再|并|然后)/.test(clause)) return false
    if (/^please\s+confirm\b/i.test(clause)) return false
    return true
  })
}

// 裸“确认…”或整条消息仅为一个裸 git 命令时，只对整条消息生效，防止多行日志中的一行 `git commit` 误触发授权。
const STANDALONE_CONFIRM = {
  commit: /^(?:(?:确认|同意)\s*提交[。！!]?|git\s+commit(?:\s+-[^\n]*)?|commit\s+(?:it|(?:the|these|all|my|this|your)\s+(?:changes|work|fix|patch))\s*[.!。！]?)\s*$/i,
  push: /^(?:(?:确认|同意)\s*(?:推送|推上去|强推|强制推送)[。！!]?|git\s+push(?:\s+[^\n]*)?)\s*$/i,
  reset: /^(?:确认|同意)\s*重置[。！!]?\s*$/,
  discard: /^(?:确认|同意)\s*(?:丢弃|清理|还原)[。！!]?\s*$/,
  branchDelete: /^(?:确认|同意)\s*(?:删(?:除)?分支|删分支)[。！!]?\s*$/,
}

const CONSENT = {
  commit: /(?:请(?:你|帮我)?|帮我|直接|现在|确认|同意|然后|[后後]|并|可以|只|分别|别忘[了记]?)\s*(?:执行\s*)?(?:`?(?:git\s+)?commit\b|提交(?:一下|吧|了|这些|这个|所有|本次|这次|当前|刚刚|刚才|修改|更改|改动|代码|并|但|[。！、，\s]|$))|(?:确认|核实|检查|验证)(?:完成)?\s*(?:(?:后|再|并|然后)\s*)+(?:执行\s*)?(?:git\s+)?提交|(?:^|[，,。；;])\s*提交(?:一下|吧|这些改动|所有改动|本次修改|这次修改|并推送|但不要推送|[。！\s]|$)|(?:把[^，,。；;\n]{1,20})提交(?:一下|吧|了)?(?=[。！，,\s]|$)|\b(?:please|go ahead and|you can|can you)\s+(?:stage\s+and\s+)?(?:git\s+)?commit\b|^\s*(?:stage\s+and\s+)?commit\s+(?:it|(?:the|these|all|my|this|your)\s+(?:changes|work|fix|patch))\b/i,
  reset: /(?:确认|同意)[^。；\n]{0,25}(?:\bgit\s+reset\s+--hard\b|硬重置)|^\s*(?:I\s+)?confirm[^.!;\n]{0,24}\bgit\s+reset\s+--hard\b/im,
  push: /(?:请(?:你|帮我)?|帮我|直接|现在|确认|同意|可以|然后|[后後]|并)\s*(?:执行\s*)?(?:`?(?:git\s+)?push\b|强推|强制推送|推送|推上去|推到远端|推一下)|(?:确认|核实|检查|验证)(?:完成)?\s*(?:(?:后|再|并|然后)\s*)+(?:执行\s*)?(?:git\s+)?(?:push|推送|强推|强制推送)|(?:^|[，,。；;\s])推一下(?:[。！\s]|$)|\b(?:please|go ahead and|confirm|you can)\s+(?:(?:stage\s+and\s+)?commit\s+and\s+)?(?:git\s+)?(?:force[ -]?)?push\b/i,
  discard: /(?:确认|同意|请(?:你|帮我)?)[^。；\n]{0,25}(?:\bgit\s+(?:clean|restore|checkout\s+--|switch)\b|丢弃未提交|清理未跟踪|还原工作区)|^\s*(?:I\s+)?confirm[^.!;\n]{0,24}\bgit\s+(?:clean|restore|checkout|switch)\b/im,
  branchDelete: /(?:确认|同意|请(?:你|帮我)?)[^。；\n]{0,25}(?:\bgit\s+branch\s+-D\b|强制?删(?:除)?分支|删掉分支)|^\s*(?:I\s+)?confirm[^.!;\n]{0,24}\bdelete\s+branch\b/im,
}
const FORCED_BRANCH_CONFIRMATION = /(?:确认|同意)[^。；\n]{0,20}(?:强推|强制推送)[^。；\n]{0,18}\b(main|master)\b|^\s*(?:I\s+)?confirm[^.!;\n]{0,24}\bforce[ -]push\s+(?:to\s+)?(main|master)\b/gim

const isPushDryRunOrHelp = (args) => {
  let dryRun = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (PUSH_VALUE.has(arg) || arg === '--repo') { i++; continue }
    if (arg === '-h' || arg === '--help') return true
    if (arg === '--dry-run' || arg === '-n') dryRun = true
    else if (arg === '--no-dry-run') dryRun = false
    else if (/^-[^-]/.test(arg)) {
      for (let j = 1; j < arg.length; j++) {
        if (arg[j] === 'o') { if (j === arg.length - 1) i++; break }
        if (arg[j] === 'n') dryRun = true
      }
    }
  }
  return dryRun
}
const isForceBranchDelete = (args) => {
  let del = false, force = false
  for (const arg of args) {
    if (arg === '--') break
    if (arg === '-D') return true
    if (arg === '-d' || arg === '--delete') del = true
    if (arg === '-f' || arg === '--force') force = true
    else if (arg === '--no-force') force = false
    if (/^-[^-]/.test(arg)) {
      if (arg.includes('D')) return true
      if (arg.includes('d')) del = true
      if (arg.includes('f')) force = true
    }
  }
  return del && force
}
const isDestructiveClean = (args) => {
  let force = false, dryRun = false
  for (const arg of args) {
    if (arg === '--') break
    if (arg === '--dry-run' || arg === '-n') dryRun = true
    else if (arg === '--no-dry-run') dryRun = false
    if (arg === '--force' || arg === '-f') force = true
    else if (arg === '--no-force') force = false
    if (/^-[^-]/.test(arg)) {
      if (arg.includes('n')) dryRun = true
      if (arg.includes('f')) force = true
    }
  }
  return force && !dryRun
}
const CHECKOUT_VALUE = new Set(['-b', '-B', '--orphan', '-U', '--unified', '--conflict', '--pathspec-from-file'])
const isWorkingTreeDiscard = (sub, args) => {
  if (args.some(arg => arg === '-h' || arg === '--help')) return false
  if (sub === 'switch') {
    for (const arg of args) {
      if (arg === '--') break
      if (arg === '-f' || arg === '--force' || arg === '--discard-changes' || (/^-[^-]+$/.test(arg) && arg.includes('f'))) return true
    }
    return false
  }
  if (sub === 'checkout') {
    const sep = args.indexOf('--')
    if (sep >= 0 && sep < args.length - 1) return true
    const beforeSep = sep >= 0 ? args.slice(0, sep) : args
    if (beforeSep.some(arg => arg === '-f' || arg === '--force' || (/^-[^-]+$/.test(arg) && arg.includes('f')))) return true
    // Detect path checkout without `--` (e.g. `git checkout .` or `git checkout HEAD a.txt`) while allowing branch switch (`git checkout main`, `git checkout -b feat base`).
    let createsBranch = false
    const operands = []
    for (let i = 0; i < beforeSep.length; i++) {
      const arg = beforeSep[i]
      if (CHECKOUT_VALUE.has(arg)) {
        if (arg === '-b' || arg === '-B' || arg === '--orphan') createsBranch = true
        i++
        continue
      }
      if (arg.startsWith('-')) continue
      operands.push(arg)
    }
    if (!createsBranch && operands.length >= 2) return true
    if (!createsBranch && operands.length === 1 && (operands[0] === '.' || operands[0] === '..' || operands[0].startsWith('./'))) return true
    return false
  }
  if (sub === 'restore') {
    let staged = false, worktree = false
    const paths = []
    let afterSep = false
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (afterSep) { paths.push(arg); continue }
      if (arg === '--') { afterSep = true; continue }
      if (arg === '--staged' || arg === '-S') { staged = true; continue }
      if (arg === '--no-staged') { staged = false; continue }
      if (arg === '--worktree' || arg === '-W') { worktree = true; continue }
      if (arg === '--no-worktree') { worktree = false; continue }
      if (arg === '-s' || arg === '--source') { i++; continue }
      if (arg.startsWith('-')) continue
      paths.push(arg)
    }
    return paths.length > 0 && (worktree || !staged)
  }
  return false
}

const PIPEFAIL_HEAD = 'Blocked by LEAN rule §7: do not combine `pipefail` with `| head` (SIGPIPE can yield exit 141). Save output to a temporary file and print a bounded excerpt, or use `| tail -c 4000`.'

/** Literal shell review guard, not a sandbox or a full Bash interpreter. */
export function bashRuleGuardReason(command, session, config = {}) {
  if (typeof command !== 'string' || command.trim() === '') return undefined
  let humanText
  const authorized = (sub, branch) => {
    // Code examples and quoted transcripts are not consent.
    humanText ??= latestHumanText(session).replace(/^\s*(?:```|~~~)[^\n]*\n[\s\S]*?(?:^\s*(?:```|~~~)[^\n]*$|(?![\s\S]))/gm, '').replace(/^\s*>[^\n]*/gm, '')
    const clauses = humanText.split(/[，,。；;！!？?\n]+/).map(clause => clause.trim()).filter(Boolean)
    const standaloneConfirm = (STANDALONE_CONFIRM[sub] ?? /$^/).test(humanText.trim())
    if (sub === 'commit') {
      const cleaned = humanText.replace(new RegExp(NON_GIT_SUBMIT.source, 'gi'), '')
      const hasConsent = actionableClauses(cleaned).some(clause => CONSENT.commit.test(clause) || /^提交这些(?:修改|更改)[。！!]?$/u.test(clause))
        || standaloneConfirm
      const hasHardNegation = clauses.some(clause => NEGATION.commit.test(clause) && !(hasConsent && PARTIAL_COMMIT_EXCLUSION.test(clause)))
      return hasConsent && !hasHardNegation
    }
    if (NEGATION[sub]?.test(humanText)) return false
    const actionable = actionableClauses(humanText)
    if (sub === 'forcePush') {
      if (NEGATION.push.test(humanText)) return false
      return branch !== null && actionable.some(clause => [...clause.matchAll(FORCED_BRANCH_CONFIRMATION)].some(match => (match[1] ?? match[2]).toLowerCase() === branch))
    }
    return standaloneConfirm || actionable.some(clause => CONSENT[sub]?.test(clause) === true
      || (sub === 'push' && /^(?:推送|推上去|推一下|推吧|强推|强制推送)(?:一下|吧)?[。！!]?$/.test(clause)))
  }
  function inspect(script, pipefail = false, depth = 0) {
    if (depth > 6) return undefined
    for (const subCmd of extractShellSubstitutions(script)) {
      const nested = inspect(subCmd, false, depth + 1)
      if (nested !== undefined) return nested
    }
    for (const { words, heredocs, afterPipe } of scanShell(script).segments) {
      const { argv, envHooksOverride, envSplitScripts } = commandArgv(words)
      for (const splitScript of envSplitScripts) {
        const nested = inspect(splitScript, false, depth + 1)
        if (nested !== undefined) return nested
      }
      const [file, ...args] = argv
      const program = executable(file)
      if (program === 'set') pipefail = pipefailSetting(args, pipefail)
      if (config.guardPipefailHead === true && pipefail && afterPipe && program === 'head') return PIPEFAIL_HEAD
      if (SHELLS.has(program)) {
        const inline = shellCommandArg(args)
        if (inline !== undefined) {
          const nested = inspect(inline.script, inline.pipefail, depth + 1)
          if (nested !== undefined) return nested
        }
        if (Array.isArray(heredocs)) {
          for (const body of heredocs) {
            const nested = inspect(body, pipefailSetting(args, false), depth + 1)
            if (nested !== undefined) return nested
          }
        }
      }
      if (program !== 'git' || config.guardUnrequestedGitWrite !== true) continue
      const [sub, operands, hooksPathOverride] = gitSubcommand(args)
      if (sub === 'commit') {
        const { dryRun, noVerify, help } = commitOptions(operands)
        if (help) continue
        if (noVerify || hooksPathOverride || envHooksOverride) return 'Blocked by LEAN rule §1: do not bypass Git hooks with `--no-verify` / `-n` or an inline `core.hooksPath` override.'
        if (!dryRun && !authorized(sub)) return 'Blocked by LEAN rule §1: Git commits are disabled by default unless the user explicitly asks to commit. Leave changes uncommitted and report the diff/status.'
      } else if (sub === 'reset' && operands.slice(0, operands.includes('--') ? operands.indexOf('--') : undefined).some(arg => /^--ha(?:r(?:d)?)?$/.test(arg)) && !authorized(sub)) {
        return 'Blocked by LEAN rule §1: `git reset --hard` discards uncommitted work and requires explicit user confirmation.'
      } else if (sub === 'push') {
        const forceTargets = protectedForceTargets(operands)
        if (forceTargets.some(branch => !authorized('forcePush', branch))) {
          return 'Blocked by LEAN rule §1: force-pushing to main/master requires explicit confirmation of that branch. If the destination is unresolved, specify it before proceeding.'
        }
        // 已显式通过 protectedForceTargets 分支强推确认时，不因 CONSENT.push 相邻词序误拦。
        if (!isPushDryRunOrHelp(operands) && forceTargets.length === 0 && !authorized('push')) {
          return 'Blocked by LEAN rule §1: `git push` requires explicit user confirmation in this turn before pushing to a remote.'
        }
      } else if (sub === 'branch' && isForceBranchDelete(operands) && !authorized('branchDelete')) {
        return 'Blocked by LEAN rule §1: `git branch -D` force-deletes a branch and requires explicit user confirmation.'
      } else if (sub === 'clean' && isDestructiveClean(operands) && !authorized('discard')) {
        return 'Blocked by LEAN rule §1: `git clean -f` permanently deletes untracked files and requires explicit user confirmation.'
      } else if ((sub === 'checkout' || sub === 'restore' || sub === 'switch') && isWorkingTreeDiscard(sub, operands) && !authorized('discard')) {
        return `Blocked by LEAN rule §1: \`git ${sub}\` discards uncommitted working-tree changes and requires explicit user confirmation.`
      }
    }
    return undefined
  }
  return inspect(command)
}
