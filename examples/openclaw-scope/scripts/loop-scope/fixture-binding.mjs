import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const work = process.cwd(),
  q = process.argv[2];
process.chdir(fileURLToPath(new URL('../../', import.meta.url)));
const { binding, base, location } = await import('./isolated.mjs');
if (!/^scope-[a-f0-9]{24}$/.test(q)) throw Error('invalid queue');
const ids = fs
  .readdirSync(path.join(base, q, 'active'))
  .filter(
    (x) =>
      x.endsWith('.json') &&
      /^[\w][\w.-]*$/.test(x.slice(0, -5)) &&
      location(q, x.slice(0, -5)) === work,
  );
if (ids.length !== 1) throw Error('no unique assigned task');
const b = binding(q, ids[0].slice(0, -5));
if (
  !b?.fixtureHash ||
  b.work !== work ||
  !fs.lstatSync(path.join(work, '.git')).isFile()
)
  throw Error('unbound fixture');
console.log(JSON.stringify(b));
