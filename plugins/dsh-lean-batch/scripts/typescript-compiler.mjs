/**
 * Select and start the TypeScript compiler this plugin builds with.
 *
 * 三个可互换实现，由 `DSH_TYPESCRIPT_COMPILER` 选择，其余代码只认这一个入口：
 *
 *   DSH_TYPESCRIPT_COMPILER=typescript6 | typescript7 | tsrs
 *
 * 规则（与上游 deepseek-harness `scripts/typescript-compiler.ts` 语义一致）：
 *
 *   1. `DSH_TYPESCRIPT_COMPILER` 显式命名时用命名的那个；
 *   2. 否则 `DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER=1` 时按机器选：CI → typescript7，本机 → tsrs；
 *   3. 都没有时用 `DEFAULT_COMPILER`（typescript6）——不改变未配置时的行为。
 *
 * 本插件同时装着 typescript 6、typescript7（官方原生 tsgo）与 tsrs（Rust 移植）。
 * 裸 `tsc` 会解析到哪个版本取决于安装布局，因此构建必须经本模块。
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 环境变量：命名编译器实现。 */
export const COMPILER_SELECTOR = 'DSH_TYPESCRIPT_COMPILER'

/** 环境变量：设为 `1` 时在未显式命名时选用实验默认值。 */
export const EXPERIMENTAL_COMPILER_SWITCH = 'DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER'

/**
 * 实现表。`typescript6` 跑在 V8 堆上，需要放大堆上限；两个原生实现拒绝
 * TS6 的 watch 轮询参数，也没有自己的轮询选项。
 */
export const IMPLEMENTATIONS = {
  typescript6: {
    package: 'typescript',
    bin: 'tsc',
    nodeArguments: ['--max-old-space-size=8192'],
    pollingWatchArguments: ['--watchFile', 'fixedPollingInterval', '--watchDirectory', 'fixedPollingInterval'],
    crossCheck: 'typescript7',
  },
  typescript7: { package: 'typescript7', bin: 'tsc', nodeArguments: [], pollingWatchArguments: [], crossCheck: 'typescript6' },
  tsrs: { package: 'tsrs', bin: 'tsrs', nodeArguments: [], pollingWatchArguments: [], crossCheck: 'typescript6' },
}

/** 默认实现：未选择时的行为。 */
export const DEFAULT_COMPILER = 'typescript6'

/** 实验开关选中的实现。 */
export const EXPERIMENTAL_COMPILERS = { ci: 'typescript7', local: 'tsrs' }

/**
 * 判断字符串是否是已知实现名。
 * @param {string} name 候选名。
 * @returns {boolean} 是否有该实现。
 */
export function isCompiler(name) {
  return Object.hasOwn(IMPLEMENTATIONS, name)
}

function experimentalSwitchEnabled(env) {
  const value = env[EXPERIMENTAL_COMPILER_SWITCH]
  if (value === undefined || value === '') return false
  if (value === '1') return true
  throw new Error(`typescript-compiler: ${EXPERIMENTAL_COMPILER_SWITCH} 设了就必须是 1，收到 ${JSON.stringify(value)}`)
}

/**
 * 解析环境选中的编译器与来源。
 * @param {NodeJS.ProcessEnv} [env] 携带三个选择变量的环境。
 * @returns {{compiler: string, source: 'named'|'experimental'|'default'}} 选择结果。
 */
export function resolveCompilerSelection(env = process.env) {
  const experimental = experimentalSwitchEnabled(env)
  const requested = env[COMPILER_SELECTOR]
  if (requested !== undefined && requested !== '') {
    if (isCompiler(requested)) return { compiler: requested, source: 'named' }
    throw new Error(
      `typescript-compiler: ${COMPILER_SELECTOR}=${JSON.stringify(requested)} 不是已知实现；可选 ${Object.keys(IMPLEMENTATIONS).join(', ')}`,
    )
  }
  if (experimental) return { compiler: EXPERIMENTAL_COMPILERS[env.CI === 'true' ? 'ci' : 'local'], source: 'experimental' }
  return { compiler: DEFAULT_COMPILER, source: 'default' }
}

/**
 * 解析环境选中的编译器。
 * @param {NodeJS.ProcessEnv} [env] 同上。
 * @returns {string} 实现名。
 */
export function resolveCompiler(env = process.env) {
  return resolveCompilerSelection(env).compiler
}

function manifestPath(compiler) {
  return fileURLToPath(import.meta.resolve(`${IMPLEMENTATIONS[compiler].package}/package.json`))
}

/**
 * 读取已安装编译器包的 manifest。
 * @param {string} compiler 实现名。
 * @returns {{name: string, version: string, bin?: Record<string,string>, tsrs?: {typescriptVersion?: string}}} manifest。
 */
export function compilerManifest(compiler) {
  return JSON.parse(readFileSync(manifestPath(compiler), 'utf8'))
}

/**
 * 生成一行实现描述。
 * @param {string} compiler 实现名。
 * @returns {string} 如 `tsrs 7.1.0-beta.tsrs5`。
 */
export function describeCompiler(compiler) {
  return `${compiler} ${compilerManifest(compiler).version}`
}

/**
 * 解析启动某实现所需的 node 参数。
 * @param {string} compiler 实现名。
 * @param {readonly string[]} compilerArguments 传给编译器的参数。
 * @returns {string[]} `process.execPath` 的参数。
 */
export function implementationArgs(compiler, compilerArguments) {
  const implementation = IMPLEMENTATIONS[compiler]
  const launcher = compilerManifest(compiler).bin?.[implementation.bin]
  if (launcher === undefined) throw new Error(`typescript-compiler: ${implementation.package} 没有声明 ${implementation.bin} 命令`)
  return [...implementation.nodeArguments, join(dirname(manifestPath(compiler)), launcher), ...compilerArguments]
}

/**
 * 本进程内执行编译器：解析并启动选中的实现。
 * @param {readonly string[]} compilerArguments 与 `tsc` 一致的参数。
 */
export function runSelectedCompiler(compilerArguments) {
  let compiler
  try {
    compiler = resolveCompiler()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
    return
  }
  const args = implementationArgs(compiler, compilerArguments)
  if (process.platform !== 'win32' && process.execve !== undefined) process.execve(process.execPath, [process.execPath, ...args])
  process.exitCode = spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1
}
