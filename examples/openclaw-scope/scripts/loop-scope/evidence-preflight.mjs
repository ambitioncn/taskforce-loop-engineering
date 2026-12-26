import path from 'node:path';
import {scope} from './router.mjs';
import {scan} from './observe.mjs';
import {baseline,compare,claims} from './changes.mjs';
import fs from 'node:fs';
import {registerHooks} from 'node:module';
import {createHash} from 'node:crypto';
import {coreHash,evidenceErrors} from './evidence.mjs';
const [file,run]=process.argv.slice(2);
try {
 if(!file||!run)throw Error('usage: evidence-preflight.mjs <assigned checkpoint.json> <run-id>');
 const st=fs.lstatSync(file);
 if(!st.isFile()||st.size>1024*1024)throw Error('expected bounded regular checkpoint');
 const cp=JSON.parse(fs.readFileSync(file,'utf8'));
 if(cp.loop_run_id!==run)throw Error('run mismatch');
 const core='file://'+process.env.HOME+'/.npm-global/lib/node_modules/taskforce-loop-engineering/lib/core.mjs';
 const loader=registerHooks({load(url,ctx,next){
  const mod=next(url,ctx);if(url!==core)return mod;
  if(createHash('sha256').update(mod.source).digest('hex')!==coreHash)throw Error('review upstream validator upgrade');
  return {...mod,source:Buffer.from(mod.source).toString()+'\nexport {validVerification};'};
 }});
 const {validVerification}=await import(core);loader.deregister();
 const errors=evidenceErrors(cp,validVerification);
 const root=process.cwd(),full=path.resolve(file),task=path.dirname(path.dirname(full));
 const [runtime,loops,q,tasks,id,...rest]=path.relative(root,task).split('/');
 if(runtime!=='runtime'||loops!=='loops'||tasks!=='tasks'||!id||rest.length||!/^[-a-zA-Z0-9_.]+$/.test(run)||fs.realpathSync(full)!==full)throw Error('invalid task location or run');
 const plan=JSON.parse(fs.readFileSync(path.join(task,'dev_plan.json'))),schema=plan.checkpoint_schema;
 const dir=scope(q);
 if(schema.task_id!==id||cp.task_id!==id||schema.checkpoint_id!==cp.checkpoint_id||full!==path.join(task,'checkpoints',schema.checkpoint_id+'.json')||(plan.project_scope?.dir??null)!==dir)throw Error('assignment mismatch');
 const before=baseline(path.join(task,run+'.work-before.json'));
 const delta=compare(root,dir,before,await scan(root,dir,before.outputs),{legacyReadOnly:true});
 if(delta.violations.length)errors.push('out-of-scope changes: '+JSON.stringify(delta.violations.slice(0,12)));
 errors.push(...claims(root,dir,task,delta,cp,before.outputs));
 console.log(JSON.stringify({checked:1,run,ok:!errors.length,files_changed:delta.files_changed,productChanges:delta.products?.length??null,productDelta:delta.products?delta.productDelta:null,coverage:delta.products?"source+products":"legacy source only; no before inventory for products",errors}));
 if(errors.length)process.exitCode=1;
}catch(e){console.error(e.message);process.exitCode=2}
