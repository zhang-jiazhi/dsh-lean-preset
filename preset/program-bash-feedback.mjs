// 只识别直接展示 stdout 的单命令写法。保留动态参数、模板插值、结果加工和其他 REPL 语句。
const literal = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\$]|\\.)*`/gs
const relay = /^(?:const|let|var)\s+([\w$]+)\s*=\s*await\s+tools\.bash\(\s*\{\s*(?:command\s*:\s*""\s*,\s*description|description\s*:\s*""\s*,\s*command)\s*:\s*""\s*,?\s*\}\s*\)\s*;\s*inspect\(\s*\1\.stdout\.text\s*\)\s*;?$/

export function plainBashRelay(code) {
  return typeof code === 'string' && code.length <= 8192 && relay.test(code.trim().replace(literal, '""'))
}

export function createProgramBashFeedback() {
  const guided = new WeakSet()
  // 宿主为每个程序分配独立令牌。弱引用允许在取消或外层抛异常时回收未展示的记录。
  const programs = new WeakMap()
  const start = token => {
    if (typeof token === 'symbol' && Symbol.keyFor(token) === undefined) {
      programs.set(token, { count: 0, issues: 0, samples: [] })
    }
  }
  const observe = (parent, value) => {
    const state = programs.get(parent)
    if (!state) return
    state.count++
    if (value?.kind !== 'foreground') return
    const flags = []
    if (value.timedOut === true) flags.push('timeout')
    if (value.aborted === true) flags.push('aborted')
    if (typeof value.stopped === 'string' && value.stopped.length > 0) flags.push('stopped')
    if (typeof value.signal === 'string' && value.signal.length > 0) flags.push(`signal ${value.signal}`)
    if (Number.isSafeInteger(value.exitCode)) {
      if (value.exitCode !== 0) flags.push(`exit ${value.exitCode}`)
    } else if (flags.length === 0) flags.push('exit unknown')
    if (flags.length === 0) return
    state.issues++
    if (state.samples.length < 4) state.samples.push(`#${state.count} ${flags.join(', ')}`)
  }
  const finish = (exec, decision, content) => {
    const state = programs.get(exec.token)
    programs.delete(exec.token)
    const notes = []
    if (state?.issues) {
      const more = state.issues - state.samples.length
      notes.push(`[LEAN bash] ${state.samples.join(' | ')}${more > 0 ? ` | +${more} more` : ''}. Check each command's exit semantics before relying on results.`)
    }
    const session = exec.agent?.session
    if (session && !guided.has(session) && plainBashRelay(exec.arguments?.code)) {
      const bash = exec.toolStep?.declarations?.find(d => d.name === 'bash')
      if (bash && (bash.host ?? 'bound') === (exec.definition?.host ?? 'bound')) {
        guided.add(session)
        notes.push('LEAN tool choice: use native bash directly for a single command. Keep run_code when computing, filtering, or reusing REPL state.')
      }
    }
    return notes.length ? { ...decision, content: [...content, { type: 'text', text: notes.join('\n') }] } : decision
  }
  return { start, observe, finish }
}
