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
      programs.set(token, { count: 0, issues: 0, samples: [], order: new Map() })
    }
  }
  // 派发时登记序号，并行 commands 的编号对应代码顺序，而非完成顺序。
  const reserve = (parent, callId, inspection) => {
    const state = programs.get(parent)
    if (!state || typeof callId !== 'string' || callId.length === 0 || state.order.has(callId)) return
    state.count += 1
    state.order.set(callId, state.count)
    state.inspection ??= inspection
  }
  const observe = (parent, value, callId) => {
    const state = programs.get(parent)
    if (!state) return
    const index = typeof callId === 'string' && state.order.has(callId) ? state.order.get(callId) : (state.count += 1)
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
    if (state.samples.length < 4) state.samples.push(`#${index} ${flags.join(', ')}`)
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
    const target = state?.inspection
    if (session && target && !guided.has(session)) {
      if (exec.toolStep?.declarations?.some(d => d.name === target && (d.host ?? 'bound') === (exec.definition?.host ?? 'bound'))) {
        guided.add(session)
        notes.push(target === 'run_code'
          ? 'LEAN tool choice: process files in this program with tools.read/grep/glob instead of inline Bash scripts.'
          : `LEAN tool choice: use tools.${target} for file inspection. Batch independent reads with Promise.all and inspect summaries.`)
      }
    } else if (session && !guided.has(session) && plainBashRelay(exec.arguments?.code)) {
      const bash = exec.toolStep?.declarations?.find(d => d.name === 'bash')
      if (bash && (bash.host ?? 'bound') === (exec.definition?.host ?? 'bound')) {
        guided.add(session)
        notes.push('LEAN tool choice: use native bash directly for one build, test, Git or CLI command. Use read/grep/glob for files and run_code for scripted checks.')
      }
    }
    return notes.length ? { ...decision, content: [...content, { type: 'text', text: notes.join('\n') }] } : decision
  }
  return { start, reserve, observe, finish }
}
