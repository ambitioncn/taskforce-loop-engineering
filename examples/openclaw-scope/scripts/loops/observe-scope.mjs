// Operator-side evidence only. Never writes a queue or starts a worker.
import {readFileSync,writeFileSync,realpathSync,lstatSync,existsSync} from 'node:fs';
import {resolve,dirname,relative,sep,isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
const [mode,receipt,...names]=process.argv.slice(2);
function check(ok,msg){if(!ok)throw Error(msg)}
check(['before','after'].includes(mode)&&receipt&&names.length,'before RECEIPT ROOT... | after RECEIPT CLAIM...');
const root=realpathSync('.'), outside=relative(root,realpathSync(dirname(resolve(receipt))));
check(outside==='..'||outside.startsWith('..'+sep),'store receipt outside workspace');
const cli=realpathSync(execFileSync('which',['loop-engineering'],{encoding:'utf8'}).trim());
const pkg=dirname(dirname(cli)), meta=JSON.parse(readFileSync(join(pkg,'package.json')));
check(meta.name==='taskforce-loop-engineering','unexpected CLI');
const {observeWork,unchangedClaims,progressConfigErrors}=await import(pathToFileURL(join(pkg,'lib/continuation-progress.mjs')));
const prior=mode==='after'?JSON.parse(readFileSync(receipt)):null;
if(prior)check(prior.root===root&&prior.version===meta.version&&prior.snapshot?.complete,'baseline mismatch');
const progress=prior?.progress??{paths:names,maxFiles:20000,maxBytes:134217728};
check(!progressConfigErrors(progress).length,'invalid progress config');
for(const n of [...progress.paths,...names]){
 check(!isAbsolute(n)&&relative(root,resolve(n))===n&&!/[\x00\r\n]/.test(n)&&n,'use canonical relative paths');
 let p=root;for(const part of n.split(sep)){
 check(!['..','runtime','.git','node_modules','.cache','.next','evidence'].includes(part),'unsafe path');
 p=join(p,part);check(!lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink(),'symlink not supported');
 }
}
const snapshot=await observeWork(root,progress,prior?.snapshot);
check(snapshot.complete,snapshot.error);
if(!prior){
 for(const n of names)check(existsSync(n)||existsSync(dirname(n)),'missing parent: '+n);
 writeFileSync(receipt,JSON.stringify({root,version:meta.version,progress,snapshot}),{flag:'wx',mode:0o600});
}else{
 for(const n of names)check(progress.paths.some(p=>p===n||n.startsWith(p+sep))&&Object.hasOwn(snapshot.files,resolve(n)),'not an observed current file: '+n);
 const errors=await unchangedClaims(root,names,prior.snapshot,snapshot);check(!errors.length,errors.join('; '));
}
console.log(JSON.stringify({mode,version:meta.version,progress,observed:Object.keys(snapshot.files).length,digest:snapshot.digest,verifiedClaims:prior?names:[]}));
