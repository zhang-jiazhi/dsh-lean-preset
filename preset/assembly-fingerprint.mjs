/**
 * 20261209-minimax — Prefix-cache assembly fingerprinting (MIT-ported from MiniMax-AI/minimax-code).
 *
 * Fingerprints only the provider-visible, KV-cache-sensitive prefix surfaces
 * (`systemPrompt` and `tools`), excluding growing conversation history so
 * regressions in static prefix stability are caught deterministically.
 */
import { createHash } from 'node:crypto'

const FINGERPRINT_LENGTH = 16

function sha256Short(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, FINGERPRINT_LENGTH)
}

function canonicalize(value, ancestors) {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new TypeError('Cannot fingerprint cyclic assembly data')
    ancestors.add(value)
    try {
      return value.map(item => canonicalize(item, ancestors))
    } finally {
      ancestors.delete(value)
    }
  }
  if (!value || typeof value !== 'object') return value
  if (ancestors.has(value)) throw new TypeError('Cannot fingerprint cyclic assembly data')

  ancestors.add(value)
  try {
    const result = {}
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      result[key] = canonicalize(item, ancestors)
    }
    return result
  } finally {
    ancestors.delete(value)
  }
}

export function canonicalStringify(value) {
  return JSON.stringify(canonicalize(value, new Set())) ?? 'null'
}

/**
 * Compute byte-sensitive fingerprints for `{ systemPrompt, tools }`.
 * Whitespace in `systemPrompt` is preserved verbatim; tool order is preserved
 * while object keys inside each tool schema are canonicalized.
 */
export function fingerprintAssembly(context = {}) {
  const toolInterfaces = (context.tools ?? []).map(tool => ({
    name: tool?.name ?? '',
    description: tool?.description ?? '',
    parameters: tool?.parameters ?? tool?.inputSchema ?? null,
  }))
  return {
    systemPrompt: sha256Short(String(context.systemPrompt ?? '')),
    tools: sha256Short(canonicalStringify(toolInterfaces)),
  }
}
