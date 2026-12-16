const NOTES = {
  read: 'Validate all ranges before dispatch: integers 1 ≤ start ≤ end, offset=start, limit=end-start+1 (≤2000).',
  grep: 'Preserve regex escapes with String.raw`\\bword\\b`.',
  multi_edit: 'Use an array of unique, non-overlapping original spans. After failure check prior writes before retrying.',
  bash: 'Check foreground exitCode, timedOut and aborted before dependent work. Nonzero exits resolve normally. Background/promoted means started only (jobId).',
  ssh: 'Check the reported exit code in text before depending on the result.',
  apply_patch: 'Check operation statuses; a stopped patch can include committed operations.',
  tool_gateway: 'Hidden tools only. Discover names and schemas first. Use calls[] only for independent work; check statuses and do not blindly retry an unknown outcome.',
}

function typeShape(schema, compact, limits, path = '') {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const shape = { ...schema }
  if (compact) delete shape.description
  // 这些约束仍由原工具处理；官方 TS 渲染器不能表示它们，留简短提示即可。
  const take = (key, suffix) => {
    if (!Number.isFinite(shape[key])) return
    limits?.push(`${path || 'arguments'} ${suffix} ${shape[key]}`)
    delete shape[key]
  }
  if (shape.type === 'array') { take('minItems', 'items ≥'); take('maxItems', 'items ≤') }
  if (shape.type === 'number' || shape.type === 'integer') { take('minimum', '≥'); take('maximum', '≤') }
  if (shape.properties && typeof shape.properties === 'object' && !Array.isArray(shape.properties)) {
    shape.properties = Object.fromEntries(Object.entries(shape.properties).map(([name, child]) => [
      name, typeShape(child, compact, limits, path ? `${path}.${name}` : name),
    ]))
  }
  for (const key of ['items', 'additionalProperties']) {
    if (Object.hasOwn(shape, key)) shape[key] = typeShape(shape[key], compact, limits, `${path}${key === 'items' ? '[]' : '.*'}`)
  }
  // 分支约束不能合并成所有合法输入必须满足的全局限制。
  if (Array.isArray(shape.oneOf)) shape.oneOf = shape.oneOf.map((child, index) =>
    typeShape(child, compact, limits, `${path || 'arguments'}.oneOf[${index}]`))
  return shape
}

export function renderLeanProgramSdk(renderToolsSdk, bindings, format) {
  const schemas = bindings.map(({ name, description, parameters, output, hasNativeSchema }) => {
    const limits = []
    const projected = typeShape(parameters, hasNativeSchema, limits)
    return {
      name, parameters: projected, output: typeShape(output, hasNativeSchema),
      description: [hasNativeSchema ? undefined : description, ...limits,
        name === 'bash' && hasNativeSchema ? 'For one build, test, Git or CLI command without processing, call native bash directly.' : undefined,
        Object.hasOwn(NOTES, name) ? NOTES[name] : undefined]
        .filter(Boolean).join(' '),
    }
  })
  // 官方模板只检查程序绑定。当前步已提供独立 bash 时，移除仅供无原生入口时使用的 pwd 示例。
  let sdk = renderToolsSdk(schemas, format)
  if (bindings.some(b => b.name === 'bash' && b.hasNativeSchema)) {
    sdk = sdk.replace(/ When no separate `bash` schema is supplied, invoke a declared `bash` binding inside `run_code`:\n\n`run_code\(\{ code: "inspect\(await tools\.bash\([^`\n]*command: 'pwd' \}\)\)", description: "Show current directory" \}\)`/, '')
  }
  return sdk
    + '\n\nUse the same-named native schemas for exact arguments and validation rules. Omit optional approval fields unless approval is available and the exact operation needs it.'
}
