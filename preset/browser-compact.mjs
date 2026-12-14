/**
 * 20261209-audit — Compact browser observation projector (inspired by
 * MiniMax Code §3.6, measured 1.38x token efficiency on DeepSeek-V4.1-Flash).
 *
 * Supports BOTH:
 *  - Fenced Playwright/MCP YAML snapshots (```yaml ... ```, line-anchored so
 *    inline backticks inside page text never truncate the tree prematurely), AND
 *  - Unfenced `dsh-browser-side` ARIA snapshots (`url: ...\ntitle: ...\n\n- ...`).
 *
 * Uses an explicit indentation stack so `- /url: ...` always attaches `[href=...]`
 * to its true parent `link` ancestor (never to a preceding child `img` or `text`),
 * while preserving 100% of actionable `[ref=...]` (including iframe `f1e12` refs)
 * and decision states (`disabled`, `checked`, `expanded`, `selected`, etc.).
 */

const BROWSER_SNAPSHOT_TOOL_RE = /(?:^|__)(?:browser_snapshot|browser_navigate|browser_click|browser_type|browser_fill_form|browser_press_key|browser_select_option|browser_tabs)$/i

const STRUCTURAL_EMPTY_ROLES = new Set([
  'generic',
  'group',
  'none',
  'presentation',
  'paragraph',
  'section',
  'region',
  'main',
  'article',
  'complementary',
  'banner',
  'contentinfo',
  'navigation',
  'list',
  'listitem',
  'rowgroup',
  'table',
  'grid',
  'document',
  'application',
])

const DECISION_ATTR_RE = /\[(?:disabled|checked|expanded|selected|active|pressed|readonly|required|invalid|level=[^\]]+|value=[^\]]+)[^\]]*\]/i
const NOISE_ATTR_RE = /\s*\[(?:cursor=pointer|focusable|hovered|nth=\d+)\]/gi
const FENCED_YAML_RE = /^```yaml\r?\n([\s\S]*?)\r?\n```(?=\r?\n|$)/gm
const BROWSER_SIDE_HEADER_RE = /^(url:\s*[^\r\n]+\r?\ntitle:\s*[^\r\n]*\r?\n\r?\n)([\s\S]+)$/

export function isBrowserSnapshotTool(toolName, rawArgs) {
  if (typeof toolName !== 'string') return false
  if (BROWSER_SNAPSHOT_TOOL_RE.test(toolName)) return true
  if (toolName === 'tool_gateway' && rawArgs && typeof rawArgs === 'object') {
    if (typeof rawArgs.name === 'string' && BROWSER_SNAPSHOT_TOOL_RE.test(rawArgs.name)) return true
  }
  return false
}

function findUrlParentIndex(stack, urlIndent) {
  // Prefer nearest ancestor `link` with strictly smaller indentation.
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i].indent < urlIndent && stack[i].role === 'link') return stack[i].outIndex
  }
  // Fallback to nearest ancestor element of any role with strictly smaller indentation.
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i].indent < urlIndent) return stack[i].outIndex
  }
  return -1
}

/**
 * Compact one ARIA/YAML tree body using an indentation stack for accurate
 * parent-child `/url:` folding.
 */
function compactYamlBlock(yamlBody) {
  const rawLines = yamlBody.split(/\r?\n/)
  const out = []
  const stack = []
  let droppedWrappers = 0

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]
    if (line.trim().length === 0) continue

    // Fold `- /url: <target>` onto its true parent `link` ancestor by indentation.
    const urlMatch = /^(\s*)-\s*\/url:\s*(.+?)\s*$/.exec(line)
    if (urlMatch) {
      const urlIndent = urlMatch[1].length
      const target = urlMatch[2].trim()
      const parentIdx = findUrlParentIndex(stack, urlIndent)
      if (target.length > 0 && parentIdx >= 0 && !out[parentIdx].includes('[href=')) {
        out[parentIdx] = `${out[parentIdx].replace(/:$/, '')} [href=${target}]`
      } else out.push(line)
      continue
    }

    // 只处理末尾真实 ref 后的属性，避免误删引号内可访问名称中的字面 `[ref=...] [cursor=...]`。
    const ref = /\[ref=[^\]]+\](?=(?:\s*\[[^\]]+\])*\s*:?\s*$)/.exec(line)
    const end = ref ? ref.index + ref[0].length : line.length
    const attrs = line.slice(end)
    const interactive = /\[(?:cursor=pointer|focusable|hovered)\]/i.test(attrs)
    // 可交互容器依赖这些属性来区别于空包装。保留它们，避免网关二次投影时移除 ref。
    const cleaned = interactive && /^\s*-\s+([a-z][a-z0-9_-]*)\s+\[ref=/i.test(line)
      ? line : line.slice(0, end) + attrs.replace(NOISE_ATTR_RE, '')
    const m = /^(\s*)-\s+([a-z][a-z0-9_-]*)(.*)$/i.exec(cleaned)
    if (m) {
      const [, indent, role, restRaw] = m
      const rawIndent = indent.length
      const roleLower = role.toLowerCase()
      const rest = restRaw.trim()
      const withoutRef = rest.replace(/\[ref=[^\]]+\]/g, '').replace(/:$/, '').trim()
      const hasQuotedText = /["'`]/.test(withoutRef)
      const hasDecisionAttr = DECISION_ATTR_RE.test(rest)
      while (stack.length > 0 && stack[stack.length - 1].indent >= rawIndent) {
        stack.pop()
      }
      if (STRUCTURAL_EMPTY_ROLES.has(roleLower) && withoutRef.length === 0 && !interactive && !hasQuotedText && !hasDecisionAttr) {
        const nextLine = rawLines[i + 1] ?? ''
        const nextUrl = /^(\s*)-\s*\/url:/.exec(nextLine)
        if (!nextUrl || nextUrl[1].length <= rawIndent) {
          droppedWrappers += 1
          continue
        }
      }
      const cappedIndent = rawIndent > 16 ? ' '.repeat(16) : indent
      const outIndex = out.length
      out.push(`${cappedIndent}- ${role}${rest ? ` ${rest}` : ''}`)
      stack.push({ indent: rawIndent, outIndex, role: roleLower })
      continue
    }

    out.push(cleaned)
  }

  return {
    text: out.join('\n'),
    droppedWrappers,
  }
}

/**
 * Compact Playwright/MCP or `dsh-browser-side` snapshot text when it achieves
 * meaningful shrinkage (>= 12%). Returns `{ text, compacted, savedChars }`.
 */
export function compactBrowserSnapshotText(text, minBytes = 2048) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') < minBytes || text.includes('[lean output truncated:')) {
    return { text, compacted: false, savedChars: 0 }
  }

  let rewritten = text
  let totalDropped = 0
  let matched = false

  FENCED_YAML_RE.lastIndex = 0
  if (FENCED_YAML_RE.test(text)) {
    FENCED_YAML_RE.lastIndex = 0
    rewritten = text.replace(FENCED_YAML_RE, (full, body) => {
      if (!/^\s*-\s+[a-z]/im.test(body)) return full
      matched = true
      const res = compactYamlBlock(body)
      totalDropped += res.droppedWrappers
      return `\`\`\`yaml\n${res.text}\n\`\`\``
    })
  } else {
    const sideMatch = BROWSER_SIDE_HEADER_RE.exec(text)
    if (sideMatch && /^\s*-\s+[a-z]/im.test(sideMatch[2])) {
      matched = true
      const res = compactYamlBlock(sideMatch[2])
      totalDropped += res.droppedWrappers
      rewritten = `${sideMatch[1]}${res.text}`
    }
  }

  if (!matched) {
    return { text, compacted: false, savedChars: 0 }
  }

  const savedChars = text.length - rewritten.length
  if (savedChars <= 0 || rewritten.length > text.length * 0.88) {
    return { text, compacted: false, savedChars: 0 }
  }
  const note = totalDropped > 0
    ? `\n[lean compact snapshot: pruned ${String(totalDropped)} empty wrapper node(s), saved ${String(savedChars)} chars; all actionable refs & hrefs preserved]`
    : `\n[lean compact snapshot: saved ${String(savedChars)} chars; all actionable refs & hrefs preserved]`
  return {
    text: `${rewritten}${note}`,
    compacted: true,
    savedChars,
  }
}
