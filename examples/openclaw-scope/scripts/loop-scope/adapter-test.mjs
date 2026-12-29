import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { adaptCore } from './adapter.mjs';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-'));
let count = 0;
// Real modules in a fresh directory, described the way installation() does.
function core(files) {
  const dir = path.join(root, String(count++));
  const coreParts = Object.entries(files).map(([name, text]) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return { file, url: pathToFileURL(file).href, hash: createHash('sha256').update(text).digest('hex') };
  });
  return { coreParts, load: () => import(coreParts[0].url), file: coreParts.at(-1).file };
}
const valid = "function valid(v) { return v === 'ok'; }\n",
  run = "export function run(v) { const seen = ['run']; return seen; }\n",
  options = {
    edits: [["const seen = ['run'];", "const seen = ['run', valid(v), ext.tag];"]],
    uses: ['valid'],
    imports: "import * as ext from 'data:text/javascript,export const tag = 1';",
  };
try {
  const layouts = {
    'one file': { 'core.mjs': valid + run },
    'helper private to another part': {
      'core.mjs': "export { run } from './core/runner.mjs';\nexport { check } from './core/judging.mjs';\n",
      'core/runner.mjs': '// valid is mentioned here but not imported\n' + run,
      'core/judging.mjs': valid + 'export const check = valid;\n',
    },
    'helper exported and already imported': {
      'core.mjs': "export { run } from './core/runner.mjs';\n",
      'core/runner.mjs': "import {\n  valid\n} from './judging.mjs';\nexport const also = valid;\n" + run,
      'core/judging.mjs': 'export ' + valid,
    },
  };
  for (const [name, files] of Object.entries(layouts)) {
    const c = core(files),
      adapter = adaptCore(c, options);
    assert.deepEqual((await c.load()).run('ok'), ['run', true, 1], name);
    const { valid: helper } = await import(adapter.definedIn.valid);
    assert.deepEqual([helper('ok'), helper('no')], [true, false], name);
    adapter.deregister();
  }
  // Counts apply to all parts together, and anything unexpected stops.
  const twice = { 'core.mjs': "import './core/b.mjs';\n// anchor\n", 'core/b.mjs': '// anchor\n' };
  adaptCore(core(twice), { edits: [['// anchor', '// edited', 2]] }).deregister();
  assert.throws(() => adaptCore(core(twice), { edits: [['// anchor', '']] }), /Loop adapter drift: \/\/ anchor/);
  assert.throws(() => adaptCore(core(twice), { edits: [['// gone', '']] }), /Loop adapter drift: \/\/ gone/);
  assert.throws(() => adaptCore(core(twice), { uses: ['valid'] }), /Loop adapter drift: valid/);
  const changed = core(twice);
  fs.appendFileSync(changed.file, '// changed');
  assert.throws(() => adaptCore(changed, {}), /Loop core changed/);
  const late = core(twice),
    adapter = adaptCore(late, {});
  fs.appendFileSync(late.file, '// changed');
  await assert.rejects(late.load(), /Loop core changed/);
  adapter.deregister();
  console.log('core adapter: single file, parts, helpers, counts and drift passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
