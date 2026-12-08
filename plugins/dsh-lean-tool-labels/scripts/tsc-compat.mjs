#!/usr/bin/env node
/**
 * `tsc-compat` 命令入口：用环境选中的编译器执行收到的参数。
 *
 * 用法：`node scripts/tsc-compat.mjs -p tsconfig.json`
 * 选择规则见 ./typescript-compiler.mjs。
 */

import { runSelectedCompiler } from './typescript-compiler.mjs'

runSelectedCompiler(process.argv.slice(2))
