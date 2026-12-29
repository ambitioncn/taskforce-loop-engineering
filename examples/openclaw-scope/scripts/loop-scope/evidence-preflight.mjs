import path from 'node:path';
import {assignment,identityErrors,readCheckpoint} from './assignment.mjs';
import {scan,verifyRoots} from './observe.mjs';
import {baseline,compare,claims} from './changes.mjs';
import fs from 'node:fs';
import {adaptCore} from './adapter.mjs';
import {installation} from './installation.mjs';
import {evidenceErrors} from './evidence.mjs';
const [file,run]=process.argv.slice(2);
try {
 if(!file||!run)throw Error('usage: evidence-preflight.mjs <assigned checkpoint.json> <run-id>');
 const cp=readCheckpoint(file);

 const loader=adaptCore(installation(),{uses:['validVerification']});
 const {validVerification}=await import(loader.definedIn.validVerification);loader.deregister();
 const root=process.cwd(),full=path.resolve(file),task=path.dirname(path.dirname(full));
 const [runtime,loops,q,tasks,id,...rest]=path.relative(root,task).split('/');
 if(runtime!=='runtime'||loops!=='loops'||tasks!=='tasks'||!id||rest.length)throw Error('invalid task location or run');
 const plan=JSON.parse(fs.readFileSync(path.join(task,'dev_plan.json')));
 const expected=assignment(root,q,id,run,plan);
 const identity=identityErrors(expected,full,cp);
 if(identity.length)throw Error(identity.join('; '));

 const errors=evidenceErrors(cp,validVerification);
 const before=baseline(path.join(task,run+'.work-before.json'));
 const work=await verifyRoots(before,q,id),dir=before.binding?null:expected.dir;
 const delta=compare(work,dir,before,await scan(work,dir,before.outputs),{legacyReadOnly:!before.binding});
 if(delta.violations.length)errors.push('out-of-scope changes: '+JSON.stringify(delta.violations.slice(0,12)));
 errors.push(...claims(work,dir,task,delta,cp,before.outputs));
 console.log(JSON.stringify({checked:1,run,ok:!errors.length,files_changed:delta.files_changed,productChanges:delta.products?.length??null,productDelta:delta.products?delta.productDelta:null,coverage:delta.products?"source+products":"legacy source only; no before inventory for products",errors}));
 if(errors.length)process.exitCode=1;
}catch(e){console.error(e.message);process.exitCode=2}
