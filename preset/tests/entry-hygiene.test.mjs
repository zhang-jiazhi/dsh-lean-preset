// Entry-shim hygiene (2026-11-29): 119 orphaned `*-entry-*.mjs` files had piled up
// because each release URL bump added a new shim and nothing removed the old one.
// An unreferenced shim is dead weight and hides which entry is actually live.
import assert from 'node:assert/strict'
import { readdir, readFile, stat } from 'node:fs/promises'
import { test } from 'node:test'

const dir = new URL('../', import.meta.url)

test('every *-entry-*.mjs shim is referenced by lean.patch.yml or a test', async () => {
  const shims = (await readdir(dir)).filter(name => /-entry-.*\.mjs$/.test(name))
  assert.ok(shims.length > 0, 'expected at least one entry shim')
  const patch = await readFile(new URL('lean.patch.yml', dir), 'utf8')
  const tests = await Promise.all((await readdir(new URL('tests/', dir)))
    .filter(name => name.endsWith('.mjs'))
    .map(name => readFile(new URL(`tests/${name}`, dir), 'utf8')))
  const corpus = [patch, ...tests].join('\n')
  const orphans = shims.filter(name => !corpus.includes(name))
  assert.deepEqual(orphans, [], `orphaned entry shims (delete them or mount them): ${orphans.join(', ')}`)
})

test('every top-level *.mjs file is reachable from lean.patch.yml or tests', async () => {
  const allMjs = (await readdir(dir)).filter(name => name.endsWith('.mjs'))
  assert.ok(allMjs.length > 0, 'expected preset .mjs modules')
  const patch = await readFile(new URL('lean.patch.yml', dir), 'utf8')
  const tests = await Promise.all((await readdir(new URL('tests/', dir)))
    .filter(name => name.endsWith('.mjs'))
    .map(name => readFile(new URL(`tests/${name}`, dir), 'utf8')))
  const sources = new Map(await Promise.all(allMjs.map(async name => [name, await readFile(new URL(name, dir), 'utf8')])))
  const seed = [patch, ...tests].join('\n')
  const reachable = new Set(allMjs.filter(name => seed.includes(name)))
  let grew = true
  while (grew) {
    grew = false
    for (const active of [...reachable]) {
      const body = sources.get(active) ?? ''
      for (const candidate of allMjs) {
        if (!reachable.has(candidate) && body.includes(candidate)) {
          reachable.add(candidate)
          grew = true
        }
      }
    }
  }
  const orphans = allMjs.filter(name => !reachable.has(name)).sort()
  assert.deepEqual(orphans, [], `orphaned top-level .mjs modules (delete or wire them): ${orphans.join(', ')}`)
})

test('no *.bak* backup files live inside the preset directory', async () => {
  const backups = (await readdir(dir)).filter(name => /\.bak/.test(name))
  assert.deepEqual(backups, [], 'keep backups under ~/.dsh/backups, not in the mounted preset directory')
})

test('every mounted *-entry-*.mjs shim is at least as fresh as its target module and local dependencies', async () => {
  const patch = await readFile(new URL('lean.patch.yml', dir), 'utf8')
  const shims = (await readdir(dir)).filter(name => /-entry-.*\.mjs$/.test(name) && patch.includes(name))
  const stale = []
  const collectDeps = async (entryFile, visited = new Set()) => {
    if (visited.has(entryFile)) return visited
    visited.add(entryFile)
    const src = await readFile(new URL(entryFile, dir), 'utf8')
    for (const m of src.matchAll(/(?:from|import)\s*\(?['"]\.\/([^'"?]+\.mjs)/g)) {
      await collectDeps(m[1], visited)
    }
    return visited
  }
  for (const shim of shims) {
    const src = await readFile(new URL(shim, dir), 'utf8')
    const match = src.match(/from\s+['"]\.\/([^'"?]+)/)
    if (!match) continue
    const sStat = await stat(new URL(shim, dir))
    const deps = await collectDeps(match[1])
    for (const dep of deps) {
      const dStat = await stat(new URL(dep, dir))
      if (dStat.mtimeMs > sStat.mtimeMs + 1000) {
        stale.push(`${shim} (${sStat.mtime.toISOString()}) < ${dep} (${dStat.mtime.toISOString()})`)
        break
      }
    }
  }
  assert.deepEqual(stale, [], `stale hot-reload entry shims (bump *-entry-*.mjs + lean.patch.yml): ${stale.join('; ')}`)
})
