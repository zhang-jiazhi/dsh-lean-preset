// Parse lean.patch.yml (and profile patches) on both 0.2.2 and 0.2.3-alpha.1.
//
// Alpha.1 removed `entryListSchema` from cordis-plugin-include, and its
// `parseEntryYaml` uses the core schema, which rejects the `!!js` expressions
// lean.patch.yml relies on. Tests only inspect the resulting static config, so
// a permissive js tag is enough; the running host still evaluates the real
// expression through include's own loader.
import { readFile } from 'node:fs/promises'

import { runtimeRequire } from './runtime-helper.mjs'

const yaml = runtimeRequire('js-yaml')

const jsExpression = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data) => typeof data === 'string' && data.length > 0,
  construct: (data) => ({ js: data }),
})

export const entrySchema = yaml.DEFAULT_SCHEMA.extend([jsExpression])

/** Parse one entry-list patch file with a placeholder for `!!js` values. */
export const loadEntryYaml = async (url = new URL('../lean.patch.yml', import.meta.url)) =>
  yaml.load(await readFile(url, 'utf8'), { schema: entrySchema })
