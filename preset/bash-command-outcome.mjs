// 只持久化原生退出信息；不把命令、输出或环境变量复制到账本元数据中。
const decorated = new WeakMap()
const NATIVE_READ_OUTCOMES_KEY = Symbol.for('lean.bashCommandOutcome.nativeReadOutcomes')
const nativeReadOutcomes = globalThis[NATIVE_READ_OUTCOMES_KEY] ?? (globalThis[NATIVE_READ_OUTCOMES_KEY] = new WeakMap())

export function recordNativeReadOutcome(key, info) {
  if (key && typeof key === 'object' && info && typeof info.path === 'string' && info.path.length > 0) {
    nativeReadOutcomes.set(key, { path: info.path })
  }
}

export function withBashOutcome(output) {
  if (!output || typeof output.render !== 'function') return output
  if (decorated.has(output)) return decorated.get(output)
  const result = { ...output, presentationMeta(args, value) {
    const original = output.presentationMeta?.(args, value) ?? {}
    const isRoutedPayload = value?.kind === 'foreground'
      && value?.exitCode === 0
      && typeof value?.stdout?.text === 'string'
      && value.stdout.text.startsWith('[LEAN native read]\n')
    const nativeRead = isRoutedPayload
      ? ((args && typeof args === 'object' ? nativeReadOutcomes.get(args) : undefined)
        ?? (value && typeof value === 'object' ? nativeReadOutcomes.get(value) : undefined))
      : undefined
    const kind = value?.kind
    if (kind === 'background' || kind === 'promoted') return { ...original, leanBash: { kind } }
    if (kind !== 'foreground') return original
    return {
      ...original,
      leanBash: {
        kind, timedOut: value.timedOut === true, exitCode: Number.isSafeInteger(value.exitCode) ? value.exitCode : null,
        ...(value.aborted === true ? { aborted: true } : {}),
        ...(typeof value.stopped === 'string' && value.stopped.length > 0 ? { stopped: true } : {}),
        ...(typeof value.signal === 'string' && value.signal.length > 0 ? { signal: value.signal } : {}),
      },
      ...(nativeRead ? { leanNativeRead: nativeRead } : {}),
    }
  } }
  decorated.set(output, result)
  return result
}

export function commandStatus(failed, info) {
  if (failed) return 'error'
  if (info?.kind === 'background' || info?.kind === 'promoted') return 'started'
  if (info?.kind !== 'foreground') return 'unknown'
  if (info.timedOut === true) return 'timeout'
  if (info.aborted === true) return 'aborted'
  if (info.stopped === true) return 'stopped'
  if (typeof info.signal === 'string' && info.signal.length > 0) return `signal ${info.signal}`
  if (!Number.isSafeInteger(info.exitCode)) return 'unknown'
  return info.exitCode === 0 ? 'ok' : `exit ${info.exitCode}`
}
