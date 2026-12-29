// Before tagging a release, record the hashes of every module it can load.
// Published entries are never rewritten: bump the version first.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runtimePins } from './scripts/loop-scope/installation.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { version } = JSON.parse(readFileSync(root + 'package.json', 'utf8'));
const file = new URL('./scripts/loop-scope/pins.json', import.meta.url);
const pins = JSON.parse(readFileSync(file, 'utf8'));
const entry = { files: runtimePins(root) };
if (Object.hasOwn(pins, version) && JSON.stringify(pins[version]) !== JSON.stringify(entry))
  throw Error(version + ' already has a different entry. Bump the version, or remove an entry that was never released.');
writeFileSync(file, JSON.stringify({ ...pins, [version]: entry }, null, 2) + '\n');
console.log('Pinned', Object.keys(entry.files).length, 'modules for', version);
