import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isReadOnlyBashArgs } from './bash-readonly-check.mjs?release=20261216-netpar'
import { scanShell } from './write-guard.mjs?release=20261215-redteam4'

const WORD = /'[^'\r\n]*'|"[^"\x60$\\\r\n]*"|&&|\||[^\s'"\x60$*?{}\[\]#!<>&();|]+/y
const TEXT = /(?:^|\/)(?:README|AGENTS|Makefile|Dockerfile)$|\.(?:md|txt|log|js|mjs|cjs|jsx|ts|tsx|json|yaml|yml|toml|ini|go|rs|py|sh|c|cpp|h|hpp|java|kt|lua|rb|xml|csv|css|html|sql)$/i
const safePath = path => typeof path === 'string' && path.length > 0 && !path.startsWith('-')
  && (!path.startsWith('~') || path === '~' || path.startsWith('~/'))
  && !/[\x00-\x1f]/.test(path) && !path.split('/').includes('..')
const isTilde = path => typeof path === 'string' && (path === '~' || path.startsWith('~/'))
const expandHome = (path, allowHome = true) => {
  if (!allowHome) return path
  return path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

// 识别单命令、绝对/未加引号 ~/ 路径 cd && 单命令，以及 nl [-ba] <file> | sed -n '<a,b>p'；不解释变量展开、通配或重定向。
function literalWords(command) {
  if (/[\r\n\x00]/.test(command)) return undefined
  const text = command.trim(), words = []
  let pos = 0
  while (pos < text.length) {
    WORD.lastIndex = pos
    const match = WORD.exec(text)
    if (!match) return undefined
    const raw = match[0]
    const quoted = /^['"]/.test(raw)
    words.push({ raw, quoted, value: quoted ? raw.slice(1, -1) : raw })
    pos = WORD.lastIndex
    if (pos < text.length && !/[ \t]/.test(text[pos])) return undefined
    while (pos < text.length && /[ \t]/.test(text[pos])) pos++
  }
  return words
}

function parseSedRange(args) {
  if (args.length !== 2 || args[0] !== '-n') return undefined
  const m = /^([1-9]\d{0,7})(?:,([1-9]\d{0,7}))?p$/.exec(args[1])
  if (!m) return undefined
  const offset = +m[1], limit = +(m[2] ?? m[1]) - offset + 1
  return limit >= 1 && limit <= 2000 ? { offset, limit } : undefined
}

function parseNlFile(words) {
  const [cmd, ...args] = words
  if (cmd !== 'nl' || args.length === 0) return undefined
  let i = 0
  while (i < args.length - 1) {
    if (args[i] === '-ba' || args[i] === '-bt' || args[i] === '-bn') { i += 1; continue }
    if (args[i] === '-b' && i + 2 < args.length) { i += 2; continue }
    return undefined
  }
  return i === args.length - 1 ? args[i] : undefined
}

function literalRoute({ command, workdir }, { expandHomePaths = true } = {}) {
  const words = literalWords(command)
  if (!words?.length) return undefined
  if (workdir !== undefined && workdir !== '.') {
    if (!safePath(workdir)) return undefined
    if (isTilde(workdir) && !expandHomePaths) return undefined
    if (!isAbsolute(expandHome(workdir, expandHomePaths))) return undefined
  }
  let base = workdir !== undefined && workdir !== '.' ? expandHome(workdir, expandHomePaths) : workdir
  if (words[0].raw === 'cd' && words[2]?.raw === '&&') {
    const dirWord = words[1]
    if (!safePath(dirWord.value)) return undefined
    if (isTilde(dirWord.value) && (dirWord.quoted || !expandHomePaths)) return undefined
    base = expandHome(dirWord.value, expandHomePaths && !dirWord.quoted)
    if (!isAbsolute(base)) return undefined
    words.splice(0, 3)
  }
  if (words.some(word => word.raw === '&&')) return undefined
  const pipeIndex = words.findIndex(word => word.raw === '|')
  if (pipeIndex >= 0) {
    if (words.some((w, idx) => idx > pipeIndex && w.raw === '|')) return undefined
    const leftWords = words.slice(0, pipeIndex)
    const left = leftWords.map(w => w.value)
    const right = words.slice(pipeIndex + 1).map(w => w.value)
    const file = parseNlFile(left)
    const fileWord = leftWords.at(-1)
    const range = right[0] === 'sed' ? parseSedRange(right.slice(1)) : undefined
    if (!file || !range || !safePath(file) || !TEXT.test(file)) return undefined
    if (isTilde(file) && (fileWord?.quoted || !expandHomePaths)) return undefined
    const expanded = expandHome(file, expandHomePaths && !fileWord?.quoted)
    const filePath = isAbsolute(expanded) || base === undefined || base === '.' ? expanded : join(base, expanded)
    return { tool: 'read', input: { file_path: filePath, offset: range.offset, limit: range.limit } }
  }
  const fileWord = words.at(-1)
  const [cmd, ...args] = words.map(word => word.value)
  const file = args.at(-1)
  if (!safePath(file) || !TEXT.test(file)) return undefined
  if (isTilde(file) && (fileWord?.quoted || !expandHomePaths)) return undefined
  const expanded = expandHome(file, expandHomePaths && !fileWord?.quoted)
  const path = isAbsolute(expanded) || base === undefined || base === '.' ? expanded : join(base, expanded)
  if (cmd === 'cat' && args.length === 1) return { tool: 'read', input: { file_path: path } }
  if (cmd === 'head') {
    const number = args.length === 3 && args[0] === '-n' ? args[1]
      : args.length === 2 ? /^-(?:n)?(\d+)$/.exec(args[0])?.[1] : args.length === 1 ? '10' : undefined
    if (/^\d+$/.test(number) && +number >= 1 && +number <= 2000) {
      return { tool: 'read', input: { file_path: path, offset: 1, limit: +number } }
    }
  }
  if (cmd === 'sed' && args.length === 3 && args[0] === '-n') {
    const range = parseSedRange(args.slice(0, 2))
    if (range) return { tool: 'read', input: { file_path: path, offset: range.offset, limit: range.limit } }
  }
  if (cmd === 'rg') {
    if (args[0] === '-n') args.shift()
    if (args[0] === '--') args.shift()
    if (args.length === 2 && args[0] && !args[0].startsWith('-')) return { tool: 'grep', input: { pattern: args[0], path } }
  }
  return undefined
}

const INSPECTION = /^(?:cd|cat|head|tail|sed|nl|rg|grep|egrep|fgrep|ls|find|tree|sort|uniq|wc|cut|echo|printf)$/
const PURE_FILE_VIEW = /^(?:cd|cat|head|sed|nl|echo|printf)$/
const FILE_READER = /^(?:cat|head|tail|sed|nl)$/
const stripQuotes = w => typeof w === 'string' && w.length >= 2 && ((w.startsWith("'") && w.endsWith("'")) || (w.startsWith('"') && w.endsWith('"'))) ? w.slice(1, -1) : w

function isHeadFlagArgs(args) {
  return args.length === 0
    || (args.length === 1 && /^-(?:n)?[1-9]\d*$/.test(args[0]))
    || (args.length === 2 && args[0] === '-n' && /^[1-9]\d*$/.test(args[1]))
}

function classifyPureFileSliceSegment(segment) {
  const words = (segment?.words ?? []).map(stripQuotes)
  const name = words[0]?.split('/').at(-1)
  if (!name || !PURE_FILE_VIEW.test(name)) return { ok: false, readsFile: false }
  const args = words.slice(1)
  if (name === 'cd' || name === 'echo' || name === 'printf') return { ok: true, readsFile: false }
  if (name === 'sed') {
    if (args.length === 2 && segment.afterPipe) return { ok: parseSedRange(args) !== undefined, readsFile: false }
    if (args.length === 3) return { ok: parseSedRange(args.slice(0, 2)) !== undefined && safePath(args[2]) && TEXT.test(args[2]), readsFile: true }
    return { ok: false, readsFile: false }
  }
  if (name === 'nl') {
    const file = parseNlFile([name, ...args])
    return { ok: file !== undefined && safePath(file) && TEXT.test(file), readsFile: true }
  }
  if (name === 'cat') {
    // 拒绝 stdin `-` 及控制字符/可见空白标志（-A/-v/-e/-t/-s 等），只允许无标志或 -n/-b。
    if (args.some(a => a === '-' || (a.startsWith('-') && a !== '-n' && a !== '-b'))) return { ok: false, readsFile: false }
    const files = args.filter(a => !a.startsWith('-'))
    return { ok: files.length > 0 && files.every(f => safePath(f) && TEXT.test(f)), readsFile: true }
  }
  if (name === 'head') {
    if (segment.afterPipe && isHeadFlagArgs(args)) return { ok: true, readsFile: false }
    const file = args.at(-1)
    return { ok: safePath(file) && TEXT.test(file) && isHeadFlagArgs(args.slice(0, -1)), readsFile: true }
  }
  return { ok: false, readsFile: false }
}

// 只纠偏独立的纯文本内联文件检查。解释器本身的版本、模块、测试、二进制/专有格式解析和 CLI 管道保留原样。
// 这只是工具建议，绝不能作为并发安全判定。
const SPECIALIZED_PROBE_RE = /\b(?:pdfplumber|pypdf2?|fitz|pymupdf|zipfile|tarfile|gzip|bz2|lzma|zstd|zstandard|sqlite3|PIL|Pillow|openpyxl|pandas|numpy|scipy|cv2|docx|pptx|plistlib|asar|protobuf|msgpack|cbor2|struct|json\.load|read_bytes|readUInt\d+|readInt\d+|readBig(?:U?Int)\d+)\b|['"]rb['"]|\.(?:pdf|zip|tar|gz|tgz|bz2|xz|zst|zstd|7z|rar|asar|sqlite3?|db|png|jpe?g|gif|webp|bmp|ico|mp3|mp4|wav|mov|wasm|bin|exe|dll|so|dylib|class|jar|pyc|parquet|avro|pb|docx|xlsx|pptx)\b/i

function inlineFileProbe(args) {
  if (typeof args?.command !== 'string' || args.command.length > 32768 || args.run_in_background || args.sandbox_permissions !== undefined) return false
  if (!/\b(?:node|python3?)\s/.test(args.command)) return false
  const { segments, redirects } = scanShell(args.command)
  if (redirects.length || segments.some(s => s.afterPipe)) return false
  const commands = segments.filter(s => s.words[0] !== 'cd')
  if (commands.length !== 1) return false
  const { words, heredocs } = commands[0]
  const [program, flag, source] = words, name = program?.split('/').at(-1)
  if (!['node', 'python', 'python3'].includes(name)) return false
  const inline = name === 'node' ? ['-e', '-p', '--eval', '--print'].includes(flag) : flag === '-c'
  const body = inline && words.length === 3 && !heredocs.length ? source
    : heredocs.length === 1 && (words.length === 1 || (words.length === 2 && flag === '-')) ? heredocs[0] : ''
  if (!body || /\b(?:write\w*|append\w*|unlink\w*|rename\w*|mkdir\w*|remove|rmtree|subprocess|child_process|pytest|unittest|spawn\w*|exec\w*)\b|['"](?:[wax][bt+]*|r[bt]?\+)['"]\s*\)/.test(body)) return false
  if (SPECIALIZED_PROBE_RE.test(body)) return false
  return /(?<![.\w])(?:readFileSync|readFile|readdirSync|readdir|read_text|listdir|walk|glob|rglob|open)\s*\(|\.(?:readFileSync|readFile|readdirSync|readdir|read_text|listdir|walk|glob|rglob)\s*\(/.test(body)
}

const UNSUPPORTED_GREP_FLAGS = new Set([
  '-v', '--invert-match', '-c', '--count', '--count-matches',
  '-L', '--files-without-match', '-o', '--only-matching',
  '-P', '--pcre2', '-U', '--multiline', '--multiline-dotall',
  '-u', '-uu', '-uuu', '--no-ignore', '--no-ignore-vcs', '--hidden',
  '--files', '--type-list', '--stats', '--json', '--vimgrep',
  '-z', '--search-zip', '-a', '--text', '--binary',
])

function hasUnsupportedGrepFlag(args) {
  for (const arg of args) {
    if (arg === '--') break
    if (!arg.startsWith('-')) continue
    if (UNSUPPORTED_GREP_FLAGS.has(arg) || arg.startsWith('--no-ignore')) return true
    if (/^-[^-]+$/.test(arg) && /[vcLoPUuza]/.test(arg.slice(1))) return true
  }
  return false
}

function hasUnsupportedFindFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (!arg.startsWith('-')) continue
    if (arg === '-type') {
      if (args[i + 1] !== 'f') return true
      i += 1
      continue
    }
    if (arg === '-name' || arg === '-iname') {
      i += 1
      continue
    }
    if (arg === '-print') continue
    return true
  }
  return false
}

// 只对有文件输入且原生 grep/glob 能等价替代的普通检索或路径查找纠偏。
// 保留 CLI 管道过滤、原生 grep 缺失旗标（-v/-c/-L/-o/-P/-U/--no-ignore/--files）以及 find 的目录/符号链接/深度查询。
function fileLookup(segments) {
  let tool
  for (const segment of segments) {
    const [file, ...args] = segment.words
    const name = file.split('/').at(-1)
    if (['cd', 'echo', 'printf'].includes(name)) continue
    if (segment.afterPipe && (name === 'head' && isHeadFlagArgs(args) || name === 'sed' && parseSedRange(args))) continue
    if (args.some(arg => ['--version', '--help', '-V'].includes(arg))) return undefined
    if (/^(?:rg|grep|egrep|fgrep)$/.test(name)) {
      if (segment.afterPipe || args.includes('-') || hasUnsupportedGrepFlag(args) || !args.some(arg => !arg.startsWith('-'))) return undefined
      if (name !== 'rg' && args.filter(arg => !arg.startsWith('-')).length < 2) return undefined
      tool = 'grep'
    } else if (name === 'ls') {
      if (args.some(arg => arg.startsWith('-') && !/^-1+$/.test(arg))) return undefined
      tool ??= 'glob'
    } else if (name === 'find') {
      if (hasUnsupportedFindFlag(args)) return undefined
      tool ??= 'glob'
    } else if (!classifyPureFileSliceSegment(segment).ok) return undefined
  }
  return tool
}

// 已解析出独立 read 后，进一步限定可直接展示为原生行视图的形式。
// cd 后只允许相对文件，使切换目录成为读取目标的一部分。
function plainReadView({ command, timeoutMs, run_in_background, sandbox_permissions }) {
  if (timeoutMs !== undefined || run_in_background || sandbox_permissions || command.includes('\\')) return false
  const words = literalWords(command)
  if (words[0].raw === 'cd') {
    words.splice(0, 3)
    const file = words[0].raw === 'nl' ? words[2] : words.at(-1)
    if (!file || isAbsolute(file.value) || isTilde(file.value)) return false
  }
  if (words[0].raw === 'nl') return words[1]?.raw === '-ba' && words[3]?.raw === '|'
  return ['cat', 'head', 'sed'].includes(words[0].raw)
}

export function planNativeBashInspection(args, options = {}) {
  if (options.enforceNativeInspection === true && inlineFileProbe(args)) return { tool: 'run_code', scripted: true }
  if (!isReadOnlyBashArgs(args)) return undefined
  const direct = literalRoute(args, options)
  if (direct !== undefined) {
    if (options.routeNativeReads && direct.tool === 'read' && plainReadView(args)) direct.nativeView = true
    return direct
  }
  // 复杂纯读识别：仅当所有分段均为纯文本切片查看且至少有一段实际读文件（不含无文件管道、tail、sed 替换、cat -A 或二进制）时才标记 compoundRead。
  const segments = scanShell(args.command).segments
  const names = segments.map(({ words }) => words[0]?.split('/').at(-1))
  if (!names.length || !names.every(name => INSPECTION.test(name))) return undefined
  if (options.enforceNativeInspection === true) {
    const tool = fileLookup(segments)
    if (tool) return { tool, lookup: true }
  }
  if (names.some(name => /^(?:rg|grep|egrep|fgrep)$/.test(name))) {
    const grepSegs = segments.filter(s => /^(?:rg|grep|egrep|fgrep)$/.test(s.words[0]?.split('/').at(-1) ?? ''))
    if (grepSegs.some(s => hasUnsupportedGrepFlag(s.words.slice(1)) || s.words.slice(1).some(a => ['--version', '--help', '-V'].includes(a)))) {
      return undefined
    }
    return { tool: 'grep' }
  }
  if (names.some(name => /^(?:ls|find|tree)$/.test(name))) {
    const findSegs = segments.filter(s => s.words[0]?.split('/').at(-1) === 'find')
    if (findSegs.some(s => hasUnsupportedFindFlag(s.words.slice(1)))) return undefined
    const lsSegs = segments.filter(s => s.words[0]?.split('/').at(-1) === 'ls')
    if (lsSegs.some(s => s.words.slice(1).some(a => /^-[^-]*[aA]/.test(a) || a === '--all' || a === '--almost-all'))) return undefined
    return { tool: 'glob' }
  }
  if (names.some(name => FILE_READER.test(name))) {
    const classified = segments.map(classifyPureFileSliceSegment)
    const pureView = segments.length >= 2 && classified.every(c => c.ok) && classified.some(c => c.readsFile)
    return pureView ? { tool: 'read', compoundRead: true } : { tool: 'read' }
  }
  return undefined
}
