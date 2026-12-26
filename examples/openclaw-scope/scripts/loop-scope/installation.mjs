// Resolve the npm package independently of the optional diagnostic PATH shim.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const pins = new Map([
  ['0.16.38', {
    core: 'e8f53d020047080a58eb100fe62d5b411c9d26a1fac71fc5e5d8324231ae4bd6',
    cli: 'd9c25d6112b9665ff27735ef94941054b0dd5e7979c181654a0a49e1e9f45f29'
  }],
  ['0.16.39', {
    core: '38fca39233527fb0b4ccff3844ec0e850115c56137ae7cb3dd8a3aa8e78d61b7',
    cli: '000b5c92a96b9492a73f7862161a4baf7d492a9685e4963e62e8ac0dc6b1200d'
  }],
  ['0.16.40', {
    core: '38fca39233527fb0b4ccff3844ec0e850115c56137ae7cb3dd8a3aa8e78d61b7',
    cli: '000b5c92a96b9492a73f7862161a4baf7d492a9685e4963e62e8ac0dc6b1200d'
  }],
  ['0.16.41', {
    core: '38fca39233527fb0b4ccff3844ec0e850115c56137ae7cb3dd8a3aa8e78d61b7',
    cli: '000b5c92a96b9492a73f7862161a4baf7d492a9685e4963e62e8ac0dc6b1200d'
  }]
]);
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
  for (const [file, hash] of [[cli, expected.cli], [core, expected.core], [progress, progressHash]]) {
    if (realpathSync(file) !== file || createHash('sha256').update(readFileSync(file)).digest('hex') !== hash)
      throw Error('Review Loop installation drift: ' + file);
  }
  return { cli, core: pathToFileURL(core).href, coreHash: expected.core,
    progress: pathToFileURL(progress).href, version: meta.version };
}
