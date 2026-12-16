/**
 * 20261130-opt10 — lean-subagent-settlement-guard: prevent dropped, skimmed, or
 * forgotten subagent deliverables without modifying host ASAR or tool catalogs.
 *
 * Addresses three failure modes measured in real long sessions
 * (e.g. session-af09fe1d on 2026-11-29):
 *   1. BUSY-TURN SKIMMED DELIVERABLE: a background subagent finishes mid-turn
 *      and injects `subagent-settled` into `next-step` while the parent is
 *      focused on another task; the parent glances past it and ends its turn
 *      without ever reading the delivered file(s) (`dialog-a`, `readbatch-a`).
 *   2. SILENTLY IGNORED INCOMPLETE SUBAGENT: a child hits `max-tokens`/`error`
 *      mid-turn and the parent neither continues it (`send_message`) nor
 *      explicitly acknowledges taking over (`tradebatch-a` turn 2).
 *   3. COLD / MISSED CALLBACK & POST-COMPACTION AMNESIA: if the parent was not
 *      resident (`fiber.state !== 2`) when a child finished, `notifySettlement`
 *      silently returns; and after compaction, running/unverified children fall
 *      out of context, causing blind `ls` polling or duplicate re-spawns.
 *
 * Mechanics (zero tool-catalog churn, strictly bounded anti-loop):
 *   - `agent/turn-stopping`:
 *       (a) Cold-reconciles any catalog child still marked `running` that is no
 *           longer running in `ctx.agents`, via read-only `sessionQuery`, to
 *           recover genuinely missed settlement callbacks.
 *       (b) Checks recently settled children whose deliverable files were not
 *           read or whose non-completed stopReason had no follow-up/ack.
 *       (c) Injects AT MOST ONE concise `next-step` notice per settlement
 *           (capped by `maxNudgesPerTurn`), letting `dsh-agent-loop` run one
 *           verification step before closing the turn.
 *   - `compaction/end` + `agent/pre-step`:
 *       After a real compaction checkpoint, echoes active running children and
 *       unverified deliverables once so the parent does not duplicate work.
 */
import { isFailedCompaction } from './compaction-epoch.mjs?release=20261214-redteam3'

import { posix, win32 } from 'node:path'
import { arbitrateStepNotice, clearStepNoticeSession } from './notice-bus.mjs?release=20261210-redteam'

export const name = 'lean-subagent-settlement-guard'
const NOTICE_SOURCE = `plugin:${name}`

/** Optional runtime lookups via ctx.get(); never blocks preset activation. */
export const inject = []

const DEFAULT_MAX_NUDGES_PER_TURN = 2
const MAX_DELIVERABLE_FILES = 6
const MAX_NOTICE_CHARS = 1400
const MAX_SUMMARY_SNIPPET = 220
const MAX_COMPACT_RECEIPT_CHARS = 1600
const CLOSING_TEXT_MARKER = 'Its closing message:'

const DELIVERABLE_EXTENSIONS = new Set([
  'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'yaml', 'yml', 'toml',
  'txt', 'log', 'html', 'htm', 'xml', 'sql', 'patch', 'diff',
  'c', 'cc', 'cpp', 'cxx', 'h', 'hh', 'hpp', 'hxx', 'rs', 'go', 'py',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'sh', 'zsh', 'bash', 'ps1', 'cmd',
])

const NEGATIVE_PREFIX_RE = /(?:未改(?:任何)?|未修改|没有修改|不改|禁止修改|未动(?:任何)?|did not modify|without modifying|no changes to|untouched)\s*[:：]?\s*$/i

const FILE_INSPECTION_TOOLS = new Set(['read', 'read_image', 'grep'])
const DELIVERY_PREFIX = /(?:\bsaved\s+|已(?:交付|生成|创建|写入|写好|产出|修改)|只写了|交付(?:文件|物)?[：:]|(?:delivered files|deliverables|artifacts|files (?:created|written|modified))\s*:|\b(?:created|wrote|generated|delivered|updated))\s*[：:]?\s*(?:[-*]\s+)?$/iu
const DELIVERY_SUFFIX = /^\s*(?:已(?:写好|写入|生成|创建|交付|产出)|(?:was |is )(?:written|created|delivered)\b)/iu

function positiveInt(value, fallback, max = 10) {
  if (!Number.isSafeInteger(value) || value < 1) return fallback
  return Math.min(value, max)
}

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function basenameOf(filePath) {
  const parts = String(filePath || '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

function normalizePath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^[`"'([{<]+|[`"')\]}>,.;:!?。，；：！？]+$/g, '')
    .replace(/^\.\//, '')
}

/**
 * Extract concrete workspace deliverable file paths from a subagent closing or
 * relay message while ignoring URLs, input binaries (.dll/.exe), globs, and
 * negated mentions like "未改任何 .cpp/.h/CMake".
 */
export function extractDeliverableFiles(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const found = []
  const seen = new Set()
  let lastDeliveryEnd = -1
  const re = /(?:`([^`\n]{2,200})`|(?<![A-Za-z0-9_./:-])([A-Za-z0-9_@~-][A-Za-z0-9_./@~-]{1,180}\.[A-Za-z0-9]{1,10})(?![A-Za-z0-9_./-]))/g
  let match
  while ((match = re.exec(text)) !== null) {
    if (found.length >= MAX_DELIVERABLE_FILES) break
    const raw = match[1] ?? match[2] ?? ''
    const idx = match.index
    // Skip URLs and hex literals
    const before = text.slice(Math.max(0, idx - 32), idx)
    if (/https?:\/\/\S*$/i.test(before) || /^https?:\/\//i.test(raw)) continue
    if (NEGATIVE_PREFIX_RE.test(before)) continue
    if (raw.includes('*') || raw.includes('\t')) continue
    // 引用、日志和代码标识符都不是交付声明；只延续明确声明中的并列清单。
    const continued = lastDeliveryEnd >= 0 && /^(?:\s|[,，、&+]|与|和|及|\band\b|\n[-*] )*$/iu.test(text.slice(lastDeliveryEnd, idx))
    if (!continued && !DELIVERY_PREFIX.test(text.slice(Math.max(0, idx - 100), idx)) && !DELIVERY_SUFFIX.test(text.slice(re.lastIndex, re.lastIndex + 40))) continue

    const clean = normalizePath(raw)
    if (!clean || clean.startsWith('.') || clean.endsWith('.')) continue
    const dot = clean.lastIndexOf('.')
    if (dot <= 0) continue
    const ext = clean.slice(dot + 1).toLowerCase()
    if (!DELIVERABLE_EXTENSIONS.has(ext)) continue
    const base = basenameOf(clean)
    const stem = base.slice(0, base.lastIndexOf('.'))
    // Require a meaningful filename stem (not bare version numbers like v1.2 or 0.1)
    if (!stem || /^\d+(?:\.\d+)*$/.test(stem)) continue
    // Bare filename without slash must still have >= 2 chars stem; paths with '/' are strong signals
    if (!clean.includes('/') && stem.length < 2) continue

    lastDeliveryEnd = re.lastIndex
    const key = clean
    if (seen.has(key)) continue
    seen.add(key)
    found.push(clean)
  }
  return found
}

function compactSettlementReceipt(message) {
  const { source, content } = message ?? {}
  if (source?.kind !== 'subagent-settled' || source.stopReason !== 'completed'
      || typeof source.senderSessionId !== 'string' || !/^[\w-]{1,128}$/.test(source.senderSessionId)) return message

  // 原生形状为状态、正文标记、单段正文。额外段可能携带诊断或结构化结果。
  if (!Array.isArray(content) || content.length !== 3 || content[1]?.text !== CLOSING_TEXT_MARKER
      || !content.every(block => block?.type === 'text' && typeof block.text === 'string')) return message
  const [status, , closing] = content
  if (closing.text.length <= MAX_COMPACT_RECEIPT_CHARS) return message
  const files = extractDeliverableFiles(closing.text)
  if (files.length === 0) return message

  const heading = `${status.text}\nDelivered files: ${files.map(file => `\`${file}\``).join(', ')}\nClosing message excerpt:\n`
  const divider = '\n…\n'
  const reference = `\n[Full receipt: the parent session's inbox event or child session ${source.senderSessionId}.]`
  const budget = MAX_COMPACT_RECEIPT_CHARS - heading.length - divider.length - reference.length
  if (budget < 240) return message
  const head = Math.ceil(budget / 2)
  const tail = budget - head
  const text = `${heading}${closing.text.slice(0, head).toWellFormed()}${divider}${closing.text.slice(-tail).toWellFormed()}${reference}`
  // 回执落盘后仍由同一文件提取规则驱动结算守卫。截断不能改变其交付清单。
  const references = extractDeliverableFiles(text)
  if (references.length !== files.length || !files.every((file, index) => file === references[index])) return message
  return { ...message, content: [{ type: 'text', text }] }
}

export function toolCallReferencesFile(toolName, argsString, filePath, cwd, deliveredCwd = cwd) {
  if (!FILE_INSPECTION_TOOLS.has(toolName)) return false
  if (typeof argsString !== 'string' || argsString.length === 0 || !filePath) return false
  let args
  try { args = JSON.parse(argsString) } catch { return false }
  const actual = args?.file_path ?? args?.path
  if (typeof actual !== 'string' || !actual) return false
  const key = (p, base) => {
    const paths = /^[A-Za-z]:[\\/]|^\\\\/.test(base || p) ? win32 : posix
    const normalized = base ? paths.resolve(base, p) : paths.normalize(p)
    return paths === win32 ? normalized.toLowerCase() : normalized
  }
  return key(actual, cwd) === key(filePath, deliveredCwd)
}

export function toolCallTargetsChild(toolName, argsString, child) {
  if (toolName !== 'send_message' && toolName !== 'subagent' && toolName !== 'subagent_fork' && toolName !== 'tool_gateway') {
    return false
  }
  if (typeof argsString !== 'string' || argsString.length === 0) return false
  let args
  try { args = JSON.parse(argsString) } catch { return false }
  if (toolName === 'tool_gateway') {
    if (args?.action !== 'call' || args.name !== 'send_message') return false
    args = args.input
  } else if (toolName !== 'send_message') return false
  return typeof args?.agent === 'string' && (args.agent === child.name || args.agent === child.childId)
}

function mentionsChild(text, child) {
  if (typeof text !== 'string' || text.length === 0) return false
  if (child.name && text.includes(child.name)) return true
  if (child.label && child.label.length >= 3 && text.includes(child.label)) return true
  return false
}

function freshState(cwd) {
  return {
    cwd,
    children: new Map(),
    inspections: new Map(),
    ptcDispatches: new Map(),
    currentTurn: 0,
    lastHumanSeq: -1,
    nudgesThisTurn: 0,
    compactedAnchorPending: false,
    pendingAnchorId: null,
  }
}

function stateFor(states, session) {
  let state = states.get(session)
  if (state === undefined) {
    state = freshState(session.header?.cwd)
    states.set(session, state)
  }
  return state
}

function disposeObservation(obs) {
  try {
    if (obs && typeof obs[Symbol.dispose] === 'function') obs[Symbol.dispose]()
    else if (obs && typeof obs.dispose === 'function') obs.dispose()
  } catch {
    // Best-effort cleanup.
  }
}

function extractMissedChildSettlement(events, minTimeMs) {
  if (!Array.isArray(events) || events.length === 0) return undefined
  let lastTurnEnd = null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/end') {
      lastTurnEnd = events[i]
      break
    }
  }
  if (lastTurnEnd === null) return undefined
  const turn = lastTurnEnd.data?.turn
  const endTime = typeof lastTurnEnd.time === 'number' ? lastTurnEnd.time : 0
  if (minTimeMs > 0 && endTime > 0 && endTime <= minTimeMs) return undefined

  let lastText = ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type === 'assistant/message') {
      const txt = textOfContent(ev.data?.message?.content).trim()
      if (txt.length > 0) {
        lastText = txt
        break
      }
    }
  }
  const stopReason = typeof lastTurnEnd.data?.reason?.kind === 'string'
    ? lastTurnEnd.data.reason.kind
    : 'completed'
  return {
    turn: Number.isSafeInteger(turn) ? turn : 1,
    endTime,
    stopReason,
    files: extractDeliverableFiles(lastText),
    snippet: lastText.replace(/\s+/g, ' ').slice(0, MAX_SUMMARY_SNIPPET),
  }
}

function buildStopGateNotice(recovered, unconsumed) {
  const lines = []
  const delivered = []
  let remainingChars = MAX_NOTICE_CHARS
  function append(child, heading, line) {
    const block = heading ? `${heading}\n${line}` : line
    const size = block.length + (lines.length ? 1 : 0)
    if (size > remainingChars && lines.length) return false
    lines.push(block.length > remainingChars ? `${block.slice(0, remainingChars - 1)}…` : block)
    remainingChars -= size
    delivered.push(child)
    return true
  }
  if (recovered.length > 0) {
    const heading = 'Recovered background subagent completion(s) whose settlement notice was missed:'
    for (const c of recovered) {
      const label = c.label ? ` ("${c.label}")` : ''
      const filePart = c.deliveredFiles.length > 0 ? ` | files: ${c.deliveredFiles.join(', ')}` : ''
      const snip = c.summarySnippet ? ` | summary: ${c.summarySnippet}` : ''
      if (!append(c, c === recovered[0] && heading, `- ${c.name}${label} [${c.stopReason}]${filePart}${snip}`)) break
    }
  }
  if (unconsumed.length > 0) {
    const heading = 'Before finishing this turn, check recently settled subagent result(s) not yet inspected:'
    for (const c of unconsumed) {
      const label = c.label ? ` ("${c.label}")` : ''
      let line
      if (c.stopReason === 'completed' && c.deliveredFiles.length > 0) {
        const remaining = c.deliveredFiles.filter(path => !c.readFiles.has(path))
        line = `- ${c.name}${label} [completed]: delivered ${remaining.join(', ')} (not opened yet). Read/verify key findings or explicitly state why skipped.`
      } else if (c.stopReason !== 'completed') {
        line = `- ${c.name}${label} [${c.stopReason}]: stopped incomplete without follow-up. Decide whether to continue via send_message, inspect partial output, or explicitly take over.`
      } else {
        line = `- ${c.name}${label} [completed]: finished mid-turn; verify and integrate its findings before concluding.`
      }
      if (!append(c, c === unconsumed[0] && heading, line)) break
    }
  }
  return { text: lines.join('\n'), delivered }
}

function buildCompactionAnchorNotice(running, unconsumed) {
  const lines = ['Context was just compacted. Active/pending subagent state:']
  if (running.length > 0) {
    lines.push('Still running in background (do NOT duplicate their work or blind-poll with ls):')
    for (const c of running.slice(0, 8)) {
      const label = c.label ? ` — ${c.label}` : ''
      lines.push(`- ${c.name}${label} [running]`)
    }
  }
  if (unconsumed.length > 0) {
    lines.push('Recently settled but deliverables not yet inspected:')
    for (const c of unconsumed.slice(0, 8)) {
      const label = c.label ? ` ("${c.label}")` : ''
      const files = c.deliveredFiles.length > 0 ? `: ${c.deliveredFiles.join(', ')}` : ''
      lines.push(`- ${c.name}${label} [${c.stopReason}]${files}`)
    }
  }
  return lines.join('\n').slice(0, MAX_NOTICE_CHARS)
}

export function apply(ctx, config = {}) {
  const maxNudgesPerTurn = positiveInt(config.maxNudgesPerTurn, DEFAULT_MAX_NUDGES_PER_TURN, 5)
  const coldReconcile = config.coldReconcile !== false
  const states = new WeakMap()
  let counter = 0

  function observe(session, event, replay = false) {
    const state = stateFor(states, session)
    if (event.type === 'workspace-root/change') {
      const remoteHost = typeof event.data?.host?.id === 'string' && event.data.host.id.length > 0 ? event.data.host.id : null
      const remoteCwd = remoteHost !== null && typeof event.data?.host?.cwd === 'string' && event.data.host.cwd.length > 0 ? event.data.host.cwd : undefined
      state.host = remoteHost
      state.cwd = remoteCwd ?? event.data?.cwd ?? session.header?.cwd
      return
    }
    if (event.type === 'turn/start') {
      if (Number.isSafeInteger(event.data?.turn)) state.currentTurn = event.data.turn
      state.nudgesThisTurn = 0
      return
    }
    if (event.type === 'turn/end') {
      state.nudgesThisTurn = 0
      state.inspections.clear()
      return
    }
    if (event.type === 'subagent/catalog') {
      const childId = event.data?.childId
      if (typeof childId !== 'string' || childId.length === 0) return
      const existing = state.children.get(childId)
      state.children.set(childId, {
        childId,
        name: typeof event.data?.name === 'string' && event.data.name ? event.data.name : childId.slice(0, 8),
        label: typeof event.data?.label === 'string' ? event.data.label : '',
        mode: typeof event.data?.mode === 'string' ? event.data.mode : 'continuable',
        status: existing?.status ?? 'running',
        stopReason: existing?.stopReason ?? null,
        spawnedSeq: event.seq,
        spawnedTime: typeof event.time === 'number' ? event.time : 0,
        settledSeq: existing?.settledSeq ?? null,
        settledTurn: existing?.settledTurn ?? null,
        settledTime: existing?.settledTime ?? 0,
        deliveredFiles: existing?.deliveredFiles ?? [],
        readFiles: existing?.readFiles ?? new Set(),
        summarySnippet: existing?.summarySnippet ?? '',
        consumed: existing?.consumed ?? false,
        remindedSeq: existing?.remindedSeq ?? null,
        recoveredTurn: existing?.recoveredTurn ?? null,
      })
      return
    }
    if (event.type === 'user/message') {
      const source = event.data?.source
      const sourceKind = source?.kind
      if (sourceKind === NOTICE_SOURCE) {
        if (replay || (typeof event.data?.id === 'string' && event.data.id === state.pendingAnchorId)) {
          state.compactedAnchorPending = false
          state.pendingAnchorId = null
        }
        return
      }
      if (sourceKind === 'user') {
        state.lastHumanSeq = event.seq
        return
      }
      if (sourceKind === 'agent-message' && typeof source?.senderSessionId === 'string') {
        const child = state.children.get(source.senderSessionId)
        if (!child) return
        const txt = textOfContent(event.data?.content)
        const files = extractDeliverableFiles(txt)
        if (files.length > 0) {
          if (!child.deliveredCwd) {
            child.deliveredCwd = state.cwd
            child.deliveredHost = state.host ?? null
          }
          child.deliveredFiles = [...new Set([...child.deliveredFiles, ...files])].slice(0, MAX_DELIVERABLE_FILES)
        }
        if (txt.trim().length > 0) {
          child.summarySnippet = txt.replace(/\s+/g, ' ').slice(0, MAX_SUMMARY_SNIPPET)
        }
        return
      }
      if (sourceKind === 'subagent-settled' && typeof source?.senderSessionId === 'string') {
        const childId = source.senderSessionId
        let child = state.children.get(childId)
        if (!child) {
          child = {
            childId,
            name: childId.slice(0, 8),
            label: '',
            mode: 'continuable',
            status: 'settled',
            stopReason: null,
            spawnedSeq: 0,
            spawnedTime: 0,
            settledSeq: null,
            settledTurn: null,
            settledTime: 0,
            deliveredFiles: [],
            readFiles: new Set(),
            summarySnippet: '',
            consumed: false,
            remindedSeq: null,
            recoveredTurn: null,
          }
          state.children.set(childId, child)
        }
        const txt = textOfContent(event.data?.content)
        const files = extractDeliverableFiles(txt)
        const omittedClosing = txt.includes('sent you a message just before finishing, so its closing message is omitted')
        const mergedFiles = omittedClosing
          ? [...new Set([...child.deliveredFiles, ...files])].slice(0, MAX_DELIVERABLE_FILES)
          : (files.length > 0 ? files : child.deliveredFiles)

        child.status = 'settled'
        child.stopReason = typeof source.stopReason === 'string' ? source.stopReason : 'completed'
        child.settledSeq = event.seq
        child.settledTurn = state.currentTurn
        child.settledTime = typeof event.time === 'number' ? event.time : child.settledTime
        if ((!omittedClosing && files.length > 0) || !child.deliveredCwd) {
          child.deliveredCwd = state.cwd
          child.deliveredHost = state.host ?? null
        }
        child.deliveredFiles = mergedFiles
        child.readFiles = new Set()
        if (!omittedClosing && txt.trim().length > 0) {
          child.summarySnippet = txt.replace(/\s+/g, ' ').slice(0, MAX_SUMMARY_SNIPPET)
        }
        // 不在此处提前标 consumed，确保消息送达后若先触发压缩仍能生成恢复锚点；
        // requireActionOnStop 的免唤醒判定延后至 agent/turn-stopping。
        child.settledDelivered = true
        child.omittedClosing = omittedClosing
        child.consumed = false
        child.remindedSeq = null
        return
      }
      return
    }
    if (event.type === 'tool/ptc-dispatch-start') {
      const data = event.data ?? {}
      if (typeof data.name === 'string' && typeof data.parentCallId === 'string' && typeof data.subCallId === 'string') {
        state.ptcDispatches.set(`${data.parentCallId}:${data.subCallId}`, { name: data.name, arguments: data.arguments })
        if (state.ptcDispatches.size > 200) state.ptcDispatches.delete(state.ptcDispatches.keys().next().value)
      }
      return
    }
    if (event.type === 'tool/ptc-dispatch') {
      const data = event.data ?? {}
      if (typeof data.name !== 'string' || typeof data.parentCallId !== 'string' || typeof data.subCallId !== 'string') return
      const key = `${data.parentCallId}:${data.subCallId}`
      const started = state.ptcDispatches.get(key)
      state.ptcDispatches.delete(key)
      if (data.isError === true || data.error !== undefined || data.message?.isError === true) return
      const argsString = typeof started?.arguments === 'string'
        ? started.arguments
        : (started?.arguments && typeof started.arguments === 'object' ? JSON.stringify(started.arguments) : '')
      if (!argsString) return
      for (const child of state.children.values()) {
        if (child.status !== 'settled' || child.consumed || child.deliveredFiles.length === 0) continue
        if ((state.host ?? null) !== (child.deliveredHost ?? null)) continue
        for (const f of child.deliveredFiles) {
          if (toolCallReferencesFile(data.name, argsString, f, state.cwd, child.deliveredCwd)) child.readFiles.add(f)
        }
        child.consumed = child.deliveredFiles.every(f => child.readFiles.has(f))
      }
      return
    }
    if (event.type === 'tool/result') {
      const data = event.data ?? {}
      const id = data.callId ?? data.message?.toolCallId ?? data.message?.source?.callId
      const inspections = state.inspections.get(id)
      const isErr = data.error !== undefined || data.isError === true || data.message?.isError === true
      if (!inspections) {
        // 识别透明分流到原生 read 的只读 Bash（带 leanNativeRead.path），同步满足子代理交付文件检查。
        const routedPath = data.meta?.leanNativeRead?.path
        if (!isErr && typeof routedPath === 'string' && routedPath.length > 0) {
          const syntheticArgs = JSON.stringify({ file_path: routedPath })
          for (const child of state.children.values()) {
            if (child.status !== 'settled' || child.consumed || child.deliveredFiles.length === 0) continue
            if ((state.host ?? null) !== (child.deliveredHost ?? null)) continue
            for (const f of child.deliveredFiles) {
              if (toolCallReferencesFile('read', syntheticArgs, f, state.cwd, child.deliveredCwd)) child.readFiles.add(f)
            }
            child.consumed = child.deliveredFiles.every(f => child.readFiles.has(f))
          }
        }
        return
      }
      state.inspections.delete(id)
      if (isErr) return
      for (const { child, seq, path, resume } of inspections) {
        if (child.settledSeq !== seq || child.status !== 'settled') continue
        if (resume) {
          child.consumed = true
          child.status = 'running'
          child.spawnedSeq = event.seq
          child.spawnedTime = event.time ?? child.spawnedTime
          child.remindedSeq = null
          continue
        }
        child.readFiles.add(path)
        child.consumed = child.deliveredFiles.every(f => child.readFiles.has(f))
      }
      return
    }
    if (event.type === 'tool/call') {
      const toolName = event.data?.name
      const argsString = typeof event.data?.arguments === 'string' ? event.data.arguments : ''
      if (typeof toolName !== 'string') return
      const inspected = []
      const cwd = state.cwd
      for (const child of state.children.values()) {
        if (toolCallTargetsChild(toolName, argsString, child)) {
          if (child.status === 'settled') inspected.push({ child, seq: child.settledSeq, resume: true })
          continue
        }
        if (child.status === 'settled' && !child.consumed && child.deliveredFiles.length > 0) {
          if ((state.host ?? null) !== (child.deliveredHost ?? null)) continue
          for (const f of child.deliveredFiles) {
            if (toolCallReferencesFile(toolName, argsString, f, cwd, child.deliveredCwd)) inspected.push({ child, seq: child.settledSeq, path: f })
          }
        }
      }
      if (inspected.length && typeof event.data.callId === 'string') state.inspections.set(event.data.callId, inspected)
      return
    }
    if (event.type === 'assistant/message') {
      const txt = textOfContent(event.data?.message?.content).trim()
      if (txt.length === 0) return
      for (const child of state.children.values()) {
        if (child.status !== 'settled' || child.consumed) continue
        if (child.settledSeq !== null && event.seq <= child.settledSeq) continue
        // Text-only completed child (no deliverable files): only consumed when its reminder was actually delivered
        // or the reply mentions it; overflow cold-recovered results must stay pending for a later notice.
        if (child.stopReason === 'completed' && child.deliveredFiles.length === 0) {
          if (child.remindedSeq === (child.settledSeq ?? -1) || mentionsChild(txt, child)) child.consumed = true
          continue
        }
        // Incomplete child (max-tokens / error / aborted): explicit textual acknowledgment/takeover suffices.
        if (child.stopReason !== 'completed' && mentionsChild(txt, child)) {
          child.consumed = true
        }
      }
      return
    }
    if (event.type === 'compaction/end') {
      if (isFailedCompaction(event)) return
      const hasRelevant = [...state.children.values()].some((c) => {
        if (c.status === 'running') return true
        if (c.status === 'settled' && !c.consumed) {
          return c.settledTurn === state.currentTurn || (c.settledSeq !== null && c.settledSeq > state.lastHumanSeq)
        }
        return false
      })
      if (hasRelevant) state.compactedAnchorPending = true
    }
  }

  function scan(session, skipSeq) {
    const state = freshState(session.header?.cwd)
    states.set(session, state)
    if (typeof session.ownEvents === 'function') {
      for (const event of session.ownEvents()) {
        if (event.seq === skipSeq) continue
        observe(session, event, true)
      }
    }
    return state
  }

  const stateOf = (session) => states.get(session) ?? scan(session)

  ctx.on('session/event', (session, event) => {
    if (session === undefined || event === undefined) return
    if (typeof session.isOwnSeq === 'function' && !session.isOwnSeq(event.seq)) return
    const cold = !states.has(session) && typeof session.ownEvents === 'function'
    if (cold) scan(session, event.seq)
    observe(session, event, cold)
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (signal?.aborted || !agent?.session || typeof agent.inject !== 'function') return
    const state = stateOf(agent.session)
    if (state.children.size === 0) return
    if (state.nudgesThisTurn >= maxNudgesPerTurn) return

    const recovered = []
    if (coldReconcile) {
      const agents = ctx.get?.('agents')
      const query = ctx.get?.('sessionQuery')
      if (typeof agents?.get === 'function' && typeof query?.observeSession === 'function') {
        for (const child of state.children.values()) {
          if (signal?.aborted) return
          if (child.status !== 'running') continue
          const live = agents.get(child.childId)
          if (live?.status === 'running') continue
          let obs
          try {
            obs = await query.observeSession(child.childId, { signal })
            if (signal?.aborted) return
            if (child.status !== 'running' || state.children.get(child.childId) !== child) continue
            const missed = extractMissedChildSettlement(obs?.events, Math.max(child.settledTime, child.spawnedTime))
            if (missed !== undefined && missed.turn !== child.recoveredTurn) {
              child.status = 'settled'
              child.stopReason = missed.stopReason
              child.settledTime = missed.endTime || Date.now()
              child.settledTurn = turn
              child.settledSeq = agent.session.seq ?? -1
              child.deliveredFiles = missed.files
              child.summarySnippet = missed.snippet
              child.readFiles = new Set()
              child.settledDelivered = false
              child.omittedClosing = false
              child.consumed = false
              child.recoveredTurn = missed.turn
              child.remindedSeq = null
              recovered.push(child)
            }
          } catch (error) {
            if (signal?.aborted) return
            ctx.logger?.warn?.(`${name}: cold reconciliation failed for child "${child.childId}": ${String(error?.message ?? error)}`)
          } finally {
            disposeObservation(obs)
          }
        }
      }
    }

    const unconsumed = []
    for (const child of state.children.values()) {
      if (recovered.includes(child)) continue
      if (child.status !== 'settled' || child.consumed) continue
      const marker = child.settledSeq ?? -1
      if (child.remindedSeq === marker) continue
      // Scope stop-gate to settlements from the current turn (or after the latest
      // human message) so historical settlements from earlier turns never re-fire.
      const recent = child.settledTurn === turn || (child.settledSeq !== null && child.settledSeq > state.lastHumanSeq)
      if (!recent) continue
      // 已正常投递到上下文的纯文字完成回执（含 send_message 省略尾注），无交付文件且无报错时无需另起一步确认。
      if (config.requireActionOnStop === true
        && child.settledDelivered === true
        && child.stopReason === 'completed'
        && child.deliveredFiles.length === 0
        && (Boolean(child.summarySnippet?.trim()) || child.omittedClosing === true)) {
        child.consumed = true
        continue
      }
      unconsumed.push(child)
    }

    if (recovered.length === 0 && unconsumed.length === 0) return
    const { text, delivered } = buildStopGateNotice(recovered, unconsumed)
    if (!text) return
    agent.inject({
      id: `lean-subagent-guard-stop-${String(turn)}-${++counter}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: {
        kind: NOTICE_SOURCE,
        form: 'notice',
        summary: `verify ${delivered.length} settled subagent result(s)`,
      },
    })
    state.nudgesThisTurn += 1
    for (const child of delivered) child.remindedSeq = child.settledSeq ?? -1
  })

  ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter' || !agent?.session) return decision
    const incoming = Array.isArray(decision.messages) ? decision.messages : []
    // Mirror dsh-agent-instructions: never turn an empty step-1 wake into an unprompted LLM request.
    if (step === 1 && incoming.length === 0) return decision
    const projected = incoming.map(compactSettlementReceipt)
    const enter = projected.some((message, index) => message !== incoming[index])
      ? { ...decision, messages: projected }
      : (Array.isArray(decision.messages) ? decision : { ...decision, messages: incoming })
    const state = stateOf(agent.session)
    if (!state.compactedAnchorPending) return enter

    const agents = ctx.get?.('agents')
    const running = []
    const unconsumed = []
    for (const child of state.children.values()) {
      if (child.status === 'running') {
        const liveStatus = typeof agents?.get === 'function' ? agents.get(child.childId)?.status : undefined
        if (liveStatus === undefined || liveStatus === 'running') running.push(child)
      } else if (child.status === 'settled' && !child.consumed) {
        const recent = child.settledTurn === state.currentTurn
          || (child.settledSeq !== null && child.settledSeq > state.lastHumanSeq)
        if (recent) unconsumed.push(child)
      }
    }
    running.sort((a, b) => (b.spawnedSeq ?? 0) - (a.spawnedSeq ?? 0))
    unconsumed.sort((a, b) => (b.settledSeq ?? 0) - (a.settledSeq ?? 0))

    if (running.length === 0 && unconsumed.length === 0) {
      state.compactedAnchorPending = false
      state.pendingAnchorId = null
      return enter
    }

    const id = `lean-subagent-guard-anchor-${String(step)}-${++counter}`
    state.pendingAnchorId = id
    const notice = {
      id,
      role: 'user',
      content: [{ type: 'text', text: buildCompactionAnchorNotice(running, unconsumed) }],
      source: { kind: NOTICE_SOURCE, form: 'notice', summary: 'active subagents re-anchor' },
    }
    return arbitrateStepNotice(agent.session, step, enter, notice, {
      mandatory: true,
      suppressAdvisory: true,
    }).decision
  })

  ctx.on('session/disposed', (session) => {
    if (session !== undefined && session !== null) {
      states.delete(session)
      clearStepNoticeSession(session)
    }
  })
}
