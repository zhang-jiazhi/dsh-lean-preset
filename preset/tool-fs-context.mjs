import { apply as installContext } from './edit-failure-context.mjs?release=20261213-redteam2'
import { toolRegistryView, prepareToolRegistry, registryState, composableTools } from './tool-registry-compat.mjs'

export const name = 'lean-tool-fs-context'
export const inject = ['tools', 'fs', 'systemPrompt', 'workingDirectory']

/** Mount the actual host registrar, then bind hints to exact read/edit/apply_patch definitions. */
export async function apply(ctx, config) {
  let loader = ctx.get('loader')
  while (loader?.[Symbol.for('cordis.original')]) loader = loader[Symbol.for('cordis.original')]
  if (typeof loader?.import !== 'function') throw new Error('LEAN filesystem context requires the host loader')
  const native = await loader.import('@deepseek-ai/dsh-tool-fs')
  await ctx.plugin(native, config)
  await prepareToolRegistry(ctx)
  const scope = composableTools(ctx.tools) ? registryState(ctx.tools).scopeOf(ctx) : undefined
  const view = toolRegistryView(ctx.tools, scope)
  const read = view.visible.get('read')
  const edit = view.visible.get('edit')
  const applyPatch = view.visible.get('apply_patch')
  if (!read || (!edit && !applyPatch)) return
  await installContext(ctx, { read, edit, applyPatch, readLimit: config?.readLimit })
}
