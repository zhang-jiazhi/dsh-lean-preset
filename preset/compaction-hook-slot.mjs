/**
 * 20261208-final — Unified single-proxy compaction method hook slot (R3).
 *
 * Replaces three independent own-property monkey-patches on `ctx.get('compaction')`
 * (`compaction-refill-guard`, `compaction-absolute-threshold`, `compaction-file-ledger`)
 * with ONE shared per-method proxy and priority-ordered owner slots.
 *
 * Guarantees:
 *  - Deterministic execution order by `priority` (higher wraps outer), independent
 *    of Cordis plugin mount order.
 *  - Overlap-reload safe: a newer generation of the same `ownerKey` replaces its
 *    slot atomically; when the older generation disposes, its stale token is a no-op.
 *  - Out-of-order sibling disposal safe: unloading plugin A removes only A's layer
 *    without clobbering or leaking plugin B.
 *  - Restores the exact original property descriptor once the last owner unloads.
 */

const SLOTS_KEY = Symbol.for('@local/dsh-agent-preset-lean/compaction-hook-slots')

const slotsOf = (engine) => {
  let slots = engine[SLOTS_KEY]
  if (!(slots instanceof Map)) {
    slots = new Map()
    Object.defineProperty(engine, SLOTS_KEY, { value: slots, configurable: true, writable: false })
  }
  return slots
}

/**
 * Install a generation-safe, priority-ordered wrapper around `engine[method]`.
 *
 * @param ctx - Cordis context owning the `effect` lifecycle.
 * @param engine - Real `compaction` service instance (`ctx.get('compaction')`).
 * @param method - Method name on `engine` (e.g. `'compactPressure'`, `'summarize'`).
 * @param options - `{ ownerKey, priority, wrap, onDispose }` where `wrap(next)` returns `(..args) => ...`.
 */
export function installCompactionHook(ctx, engine, method, { ownerKey, priority = 0, wrap, onDispose } = {}) {
  const slots = slotsOf(engine)
  const existing = slots.get(method)
  const baseOriginal = existing ? existing.original : engine[method]
  if (typeof baseOriginal !== 'function') {
    throw new TypeError(`${ownerKey}: compaction.${method} is missing`)
  }
  const token = Symbol(`${ownerKey}:${method}`)

  return ctx.effect(() => {
    let slot = slots.get(method)
    if (!slot) {
      const descriptor = Object.getOwnPropertyDescriptor(engine, method)
      const layers = new Map()
      const proxy = function compactionHookSlotProxy(...args) {
        const receiver = this ?? engine
        const ordered = [...layers.values()].sort((a, b) => a.priority - b.priority)
        let fn = (...innerArgs) => slot.original.apply(receiver, innerArgs)
        for (const layer of ordered) {
          const nextFn = fn
          const wrapped = layer.wrap(nextFn)
          fn = (...innerArgs) => wrapped.apply(receiver, innerArgs)
        }
        return fn.apply(receiver, args)
      }
      slot = { original: baseOriginal, descriptor, proxy, layers }
      slots.set(method, slot)
      engine[method] = proxy
    }
    slot.layers.set(ownerKey, { ownerKey, priority, token, wrap })

    return () => {
      const currentSlot = slots.get(method)
      const entry = currentSlot?.layers.get(ownerKey)
      const isOwner = Boolean(entry && entry.token === token)
      // Only invoke external state rollback when truly unloading (not replaced by a newer overlap generation).
      if (isOwner) {
        try { onDispose?.() } catch { /* best-effort cleanup */ }
        currentSlot.layers.delete(ownerKey)
      }
      if (!currentSlot) return
      if (currentSlot.layers.size === 0) {
        if (engine[method] === currentSlot.proxy) {
          if (currentSlot.descriptor !== undefined) Object.defineProperty(engine, method, currentSlot.descriptor)
          else delete engine[method]
        }
        slots.delete(method)
        if (slots.size === 0) {
          delete engine[SLOTS_KEY]
        }
      }
    }
  })
}
