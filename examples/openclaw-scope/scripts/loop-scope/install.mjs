import {installation} from './installation.mjs';
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
const {cli}=installation();
const entry='scripts/loops/openclaw-loop.mjs';
const data=fs.readFileSync(entry,'utf8');
const target="#!/usr/bin/env node\nimport '../loop-scope/entry.mjs';\n";
if(data===target)process.exit(0);
// Only the validated absolute CLI literal varies across npm prefixes.
const literal=JSON.stringify(cli);
const templates=new Set([
 '739792b0ebaa9dc8f21c6834eaa4289c1df23814ad5146578ef5bc8081c143c6', // en
 'ee07bb03f43380d2b055764d80592b262d8421ec60b278b850caee61bbae4075'  // zh
]);
if(data.split(literal).length!==2 ||
   !templates.has(createHash('sha256').update(data.replace(literal,'"<CLI>"')).digest('hex')))
 throw Error('Review generated wrapper drift before installing');
if(process.argv[2]!=='--apply')throw Error('Run isolated verification before --apply');
const tmp=entry+'.'+randomUUID();
fs.writeFileSync(tmp,target,{flag:'wx',mode:fs.statSync(entry).mode&511});
fs.renameSync(tmp,entry);
