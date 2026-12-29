// Resolve the npm package independently of the optional diagnostic PATH shim.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const pins = new Map(Object.entries(JSON.parse(readFileSync(new URL('./pins.json', import.meta.url), 'utf8'))));
const progressHash = 'cc90e6f4717062f5708318bd9b3a5a243b61234247a9f0ba67595aabf56942b6';
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const cliName = 'bin/loop-engineering.mjs', coreName = 'lib/core.mjs';

export function packageRoot() {
  const prefix = process.env.LOOP_SCOPE_NPM_PREFIX ?? path.join(homedir(), '.npm-global');
  if (!path.isAbsolute(prefix)) throw Error('Expected an absolute Loop npm prefix');
  return realpathSync(path.join(prefix, 'lib/node_modules/taskforce-loop-engineering'));
}

function modules(root, dir) {
  return readdirSync(path.join(root, dir)).sort().flatMap(name => {
    const file = dir + '/' + name, stat = lstatSync(path.join(root, file));
    if (stat.isSymbolicLink()) throw Error('Review Loop installation drift: ' + path.join(root, file));
    return stat.isDirectory() ? modules(root, file) : name.endsWith('.mjs') ? [file] : [];
  });
}
// Every module the CLI can load. Releases after 0.16.44 pin exactly this set.
export function runtimePins(root) {
  return Object.fromEntries([cliName, ...modules(root, 'lib')].map(name => [name, digest(path.join(root, name))]));
}
// 0.16.38 to 0.16.44 pinned these files only, and kept all of core in one file.
const earlierPins = expected => ({
  [cliName]: expected.cli, [coreName]: expected.core, 'lib/continuation-progress.mjs': progressHash,
  ...(expected.taskRisk ? { 'lib/task-risk.mjs': expected.taskRisk } : {})
});

export function installation() {
  const root = packageRoot();
  const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const expected = pins.get(meta.version);
  if (meta.name !== 'taskforce-loop-engineering' || !expected)
    throw Error('Review unsupported Loop installation: ' + meta.version);
  const files = expected.files ?? earlierPins(expected);
  for (const [name, hash] of Object.entries(files)) {
    const file = path.join(root, name);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file || digest(file) !== hash)
      throw Error('Review Loop installation drift: ' + file);
  }
  // An added module must not run unreviewed, least of all a part of core.
  for (const name of modules(root, 'lib'))
    if (!Object.hasOwn(files, name) && (expected.files || name.startsWith('lib/core/')))
      throw Error('Review Loop installation drift: ' + path.join(root, name));
  const url = name => pathToFileURL(path.join(root, name)).href;
  return { cli: path.join(root, cliName), core: url(coreName), progress: url('lib/continuation-progress.mjs'),
    // Core is lib/core.mjs, alone or re-exporting the parts in lib/core/.
    coreParts: Object.keys(files).filter(name => name === coreName || name.startsWith('lib/core/'))
      .map(name => ({ file: path.join(root, name), url: url(name), hash: files[name] })),
    version: meta.version };
}
