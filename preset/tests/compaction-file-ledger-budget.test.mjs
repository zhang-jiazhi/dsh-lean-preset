import assert from 'node:assert/strict'
import { test } from 'node:test'
import { homedir } from 'node:os'
import nodePath from 'node:path'
import { basename } from 'node:path'
import {
  CHARS_PER_TOKEN,
  ROLE_OVERHEAD,
  displayPath,
  pathsOfCall,
  HEADROOM_RESERVE_TOKENS,
  ledgerAllowance,
  ledgerText,
  regionTokens,
  summaryTokens,
} from '../compaction-file-ledger.mjs'

const OPTIONS = { maxFiles: 40, maxChars: 2400 }

/** Price helper mirroring the meter: 4 chars per token plus 4 per block. */
const est = text => Math.ceil(text.length / CHARS_PER_TOKEN) + 4

test('allows nothing when the model summary already fills the region', () => {
  assert.equal(ledgerAllowance(1000, 1000, OPTIONS), 0)
  assert.equal(ledgerAllowance(1000, 2000, OPTIONS), 0)
})

test('reserves a fixed safety margin between the ledger and the region size', () => {
  // 10,000 region - 1,000 summary - 256 reserve = 8,744 tokens of headroom,
  // which is far above the 2400-character ceiling, so the ceiling binds.
  assert.equal(ledgerAllowance(10_000, 1_000, OPTIONS), OPTIONS.maxChars)
  // A tight region must return the headroom, not the ceiling.
  const tight = ledgerAllowance(1_500, 1_000, OPTIONS)
  assert.equal(tight, (1_500 - 1_000 - HEADROOM_RESERVE_TOKENS) * CHARS_PER_TOKEN)
  assert.ok(tight > 0 && tight < OPTIONS.maxChars)
})

test('refuses to spend on a non-numeric or non-finite region price', () => {
  for (const [region, summary] of [[undefined, 10], [10, undefined], [Number.NaN, 10], [10, Number.POSITIVE_INFINITY]]) {
    assert.equal(ledgerAllowance(region, summary, OPTIONS), 0, `${String(region)}/${String(summary)}`)
  }
})

test('prices a replayed region the same way the meter prices messages', () => {
  const text = 'old history word '.repeat(100)
  const input = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
      { role: 'user', content: [{ type: 'text', text }] },
    ],
  }
  // The system head is replayed into the auxiliary call but is never inside the
  // replaced range, so it must not count toward the allowance.
  const expected = 4 + est(text)
  assert.equal(regionTokens(input), expected)
  assert.equal(regionTokens({}), 0)
  assert.equal(regionTokens({ messages: 'not an array' }), 0)
})

test('counts a leading non-system message, which the engine does compact', () => {
  const text = 'user history '.repeat(50)
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text }] }] }
  assert.equal(regionTokens(input), 4 + est(text))
})

test('never discounts a system message that is not the surface head', () => {
  // Only index 0 can be the protected head; a later system message sits inside
  // the replaced range and must be priced. A system message prices as the
  // rendered prompt (`estimateSystemMessage`): text density + 4 role tokens,
  // with no per-block overhead.
  const input = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'head' }] },
      { role: 'system', content: [{ type: 'text', text: 'later system' }] },
    ],
  }
  assert.equal(regionTokens(input), Math.ceil('later system'.length / CHARS_PER_TOKEN) + ROLE_OVERHEAD)
})

test('does not inflate the allowance for a large session head', () => {
  // A 120 KB system head would otherwise add ~30,000 estimated tokens of
  // phantom headroom and let the ledger flip the engine's size check.
  const big = 'x'.repeat(120_000)
  const input = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: big }] },
      { role: 'user', content: [{ type: 'text', text: 'small region' }] },
    ],
  }
  assert.equal(regionTokens(input), 4 + est('small region'))
})

test('prices the model summary blocks by text length', () => {
  assert.equal(summaryTokens([{ type: 'text', text: 'abcd' }]), 1 + 4)
  assert.equal(summaryTokens(undefined), 0)
})

test('rendered ledger never exceeds the allowance it was given', () => {
  const read = new Set(Array.from({ length: 60 }, (_, index) => `src/dir/file-${String(index)}.ts`))
  for (const maxChars of [200, 500, 1200, 2400]) {
    const text = ledgerText({ read, modified: new Set() }, { maxFiles: 40, maxChars })
    assert.ok(text.length <= maxChars, `allowance ${String(maxChars)} respected (got ${String(text.length)})`)
  }
})

test('returns an empty ledger when the allowance cannot fit the explanatory line', () => {
  const read = new Set(['src/a.ts'])
  assert.equal(ledgerText({ read, modified: new Set() }, { maxFiles: 40, maxChars: 40 }), '')
  assert.equal(ledgerText({ read, modified: new Set() }, { maxFiles: 40, maxChars: 0 }), '')
})

test('a below-reserve allowance yields no ledger at all, so the checkpoint still shrinks', () => {
  // Region barely larger than the summary: the allowance is zero, and the
  // engine's "summary is not smaller" check therefore cannot be flipped.
  const summary = summaryTokens([{ type: 'text', text: 'model summary' }])
  // Just inside the reserve: no headroom to spend.
  const region = summary + HEADROOM_RESERVE_TOKENS - 1
  const allowance = ledgerAllowance(region, summary, OPTIONS)
  assert.equal(allowance, 0)
  const text = ledgerText({ read: new Set(['src/a.ts']), modified: new Set() }, { maxFiles: 40, maxChars: allowance })
  assert.equal(text, '')
})

test('relativises Windows paths written with either separator', () => {
  // Verified red-team counterexamples: a plain startsWith comparison failed
  // every one of these.
  assert.equal(displayPath('C:/work/a.ts', 'C:\\work'), 'a.ts')
  assert.equal(displayPath('C:\\work\\a.ts', 'C:/work'), 'a.ts')
  assert.equal(displayPath('C:/work/proj/a.ts', 'C:\\work\\proj'), 'a.ts')
  assert.equal(displayPath('C:\\work\\proj\\a.ts', 'C:\\work\\proj\\'), 'a.ts')
})

test('relativises Windows paths case-insensitively', () => {
  assert.equal(displayPath('C:\\Work\\Proj\\a.ts', 'C:\\work\\proj'), 'a.ts')
  assert.equal(displayPath('c:\\work\\proj\\a.ts', 'C:\\work\\proj'), 'a.ts')
})

test('collapses duplicate separators and dot segments instead of mangling the path', () => {
  // The naive prefix strip produced "/a.ts" and "./a.ts" for these.
  assert.equal(displayPath('/Users/dev/project//src/a.ts', '/Users/dev/project'), 'src/a.ts')
  assert.equal(displayPath('/Users/dev/project/./src/a.ts', '/Users/dev/project'), 'src/a.ts')
  assert.equal(displayPath('/Users/dev/project/../project/src/a.ts', '/Users/dev/project'), 'src/a.ts')
})

test('expands a leading tilde so one file is not recorded twice', () => {
  const home = homedir()
  // 350 real file_path values start with "~"; resolving them verbatim used to
  // produce a second, different-looking entry for the same file.
  assert.equal(displayPath(`~${nodePath.sep}a.ts`, home), 'a.ts')
  assert.equal(displayPath('~', home), basename(home))
})

test('keeps a path outside the cwd in the familiar absolute form', () => {
  assert.equal(displayPath('/elsewhere/b.ts', '/Users/dev/project'), '/elsewhere/b.ts')
  assert.equal(displayPath('../sibling/c.ts', '/Users/dev/project'), '../sibling/c.ts')
})

test('relative path stays relative when no cwd is known', () => {
  assert.equal(displayPath('src/a.ts', undefined), 'src/a.ts')
  assert.equal(displayPath('src/a.ts', ''), 'src/a.ts')
})

test('read_image is recorded as a read because it names a file the model saw', () => {
  const paths = pathsOfCall('read_image', { file_path: '/w/shot.png' })
  assert.deepEqual(paths.read, ['/w/shot.png'])
  assert.deepEqual(paths.modified, [])
})
