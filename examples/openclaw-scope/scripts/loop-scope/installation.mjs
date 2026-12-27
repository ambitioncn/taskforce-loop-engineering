// Resolve the npm package independently of the optional diagnostic PATH shim.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const pins = new Map(Object.entries(JSON.parse(readFileSync(new URL('./pins.json', import.meta.url), 'utf8'))));
const progressHash = 'cc90e6f4717062f5708318bd9b3a5a243b61234247a9f0ba67595aabf56942b6';

export function packageRoot() {
  const prefix = process.env.LOOP_SCOPE_NPM_PREFIX ?? path.join(homedir(), '.npm-global');
  if (!path.isAbsolute(prefix)) throw Error('Expected an absolute Loop npm prefix');
  return realpathSync(path.join(prefix, 'lib/node_modules/taskforce-loop-engineering'));
}

export function installation() {
  const root = packageRoot();
  const meta = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const expected = pins.get(meta.version);
  if (meta.name !== 'taskforce-loop-engineering' || !expected)
    throw Error('Review unsupported Loop installation: ' + meta.version);
  const cli = path.join(root, 'bin/loop-engineering.mjs');
  const core = path.join(root, 'lib/core.mjs');
  const progress = path.join(root, 'lib/continuation-progress.mjs');
  const checks = [[cli, expected.cli], [core, expected.core], [progress, progressHash]];
  if (expected.taskRisk) checks.push([path.join(root, 'lib/task-risk.mjs'), expected.taskRisk]);
  for (const [file, hash] of checks) {
    if (realpathSync(file) !== file || createHash('sha256').update(readFileSync(file)).digest('hex') !== hash)
      throw Error('Review Loop installation drift: ' + file);
  }
  return { cli, core: pathToFileURL(core).href, coreHash: expected.core,
    progress: pathToFileURL(progress).href, version: meta.version };
}
