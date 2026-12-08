// Entry-shim hygiene (2026-11-29): 119 orphaned `*-entry-*.mjs` files had piled up
// because each release URL bump added a new shim and nothing removed the old one.
// An unreferenced shim is dead weight and hides which entry is actually live.
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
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

test('no *.bak* backup files live inside the preset directory', async () => {
  const backups = (await readdir(dir)).filter(name => /\.bak/.test(name))
  assert.deepEqual(backups, [], 'keep backups under ~/.dsh/backups, not in the mounted preset directory')
})
