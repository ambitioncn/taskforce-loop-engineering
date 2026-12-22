import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,writeFile,readFile,chmod,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import tls from 'node:tls';
import http from 'node:http';
import { X509Certificate, createHash } from 'node:crypto';
import { digest } from '../lib/review-host.mjs';
import { createReviewIdentityHost } from '../lib/review-identity-provider.mjs';

const hash=x=>createHash('sha256').update(x).digest('hex');
test('private mTLS host and single-use model result',async t=>{
  const home=await mkdtemp(tmpdir()+'/identity-');
  t.after(()=>rm(home,{recursive:true,force:true}));
  const write=(name,obj)=>writeFile(home+'/'+name,JSON.stringify(obj),{mode:0o600});
  await mkdir(home+'/ledger',{mode:0o700});
  await write('model.json',{model:'fixed'});
  async function certificate(name){
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
      '-nodes','-subj','/CN=localhost','-days','1','-out',name+'.crt','-keyout',name+'.key'],
      {cwd:home,stdio:'ignore'});
    const cert=await readFile(home+'/'+name+'.crt');
    return {cert,key:await readFile(home+'/'+name+'.key'),id:hash(new X509Certificate(cert).raw)};
  }
  const a=await certificate('a'),b=await certificate('b'),server=await certificate('server');
  const listener=tls.createServer({...server,ca:[a.cert,b.cert],requestCert:true,rejectUnauthorized:true});
  listener.listen(home+'/tls');
  await once(listener,'listening');
  t.after(()=>listener.close());
  async function connect(credentials){
    const ready=once(listener,'secureConnection');
    const client=tls.connect({...credentials,path:home+'/tls',servername:'localhost',ca:server.cert});
    const [socket]=await ready;
    t.after(()=>{client.destroy();socket.destroy()});
    return socket;
  }
  const dev=await connect(a),runner=await connect(b);
  let calls=0,verdict='accept';
  const backend=http.createServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    const q=JSON.parse(body);
    assert.equal(q.model,'fixed');
    assert.equal(q.tools,undefined);
    assert.equal(q.messages.length,2);
    calls++;
    res.end(JSON.stringify({model:q.model,choices:[{finish_reason:'stop',message:{
      role:'assistant',content:JSON.stringify({verdict,reason:'local evidence'})}}]}));
  });
  backend.listen(home+'/model.sock');
  await once(backend,'listening');
  await chmod(home+'/model.sock',0o600);
  t.after(()=>backend.close());
  const host=await createReviewIdentityHost(home);
  for (const sequence of [1,2,3,4]){
    const prepare={purpose:'execution_scope',root:'/fixture',project:'P',item:'I',sequence,queue:'q',
      submittedBy:{taskId:'dev',queue:'q'},specSha256:digest('spec'),itemSha256:digest('item')};
    const key=digest(['/fixture','P','I',sequence]);
    const scope={summary:'local only',localTechnical:true,external:false};
    const entry={path:'snapshot',sourcePath:'source',sha256:hash('sample')};
    const evidence=[{sourcePath:entry.sourcePath,sha256:entry.sha256,text:'sample'}];
    const {queue,...base}=prepare;
    const binding={...base,tier:'auto',summary:scope.summary,submittedBy:{...prepare.submittedBy,cli:false},
      evidence:[entry],reviewTask:{queue,taskId:'review'},requestSha256:digest('request')};
    const grant={prepare,scope,evidence,developer:a.id,runner:b.id,expires:Date.now()+60000,
      revoked:false,verification:{status:'PASS',
        inputs:digest({prepare,scope,evidence}),reportSha256:digest('report')}};
    const save=patch=>write(key+'.json',{...grant,...patch});
    const p={phase:'prepare',binding:prepare};
    await save({expires:0});
    await assert.rejects(host.consume(dev,p));
    await save({evidence:[{...evidence[0],text:'other'}]});
    await assert.rejects(host.consume(dev,p));
    await save({});
    await assert.rejects(host.consume(runner,p));
    await assert.rejects(host.consume({authorized:true,name:'dev'},p));
    const proof=({purpose,scopeSha256,developer,reviewer,receipt,eventSha256})=>
      ({purpose,scopeSha256,developer,reviewer,receipt,eventSha256});
    const prepared=proof(await host.consume(dev,p));
    const submit={phase:'submit',binding,assignment:null,prepared};
    await assert.rejects(host.consume(dev,{...submit,binding:{...binding,summary:'external'}}));
    await assert.rejects(host.consume(dev,submit));
    grant.bindingSha256=digest(binding);
    await save({});
    await assert.rejects(host.consume(dev,{...submit,binding:{...binding,evidence:[{...entry,path:'changed'}]}}));
    const bound=r=>({...proof(r),bindingSha256:digest(binding),itemSha256:binding.itemSha256,specSha256:binding.specSha256});
    const assignment=bound(await host.consume(dev,submit));
    const d={phase:'dispatch',binding,assignment,runId:'run'};
    await assert.rejects(host.consume(runner,d));
    grant.runId='run';
    await save({});
    await assert.rejects(host.consume(dev,d));
    const dispatch=bound(await host.consume(runner,d));
    const review={phase:'review',binding,assignment,runId:'run',dispatch,verdict:'accept',reason:'local evidence'};
    await assert.rejects(host.consume(runner,review));
    await assert.rejects(host.infer(dev,key));
    verdict=['','accept','reject','invalid','accept'][sequence];
    if(sequence===3){
      await assert.rejects(host.infer(runner,key));
      await assert.rejects(host.infer(runner,key));
      continue;
    }
    const result=await host.infer(runner,key);
    await assert.rejects(host.infer(runner,key));
    Object.assign(review,result);
    await assert.rejects(host.consume(dev,review));
    await assert.rejects(host.consume(runner,{...review,reason:'changed'}));
    if(sequence===4){
      await save({revoked:true});
      await assert.rejects(host.consume(runner,review));
      await save({});
      await assert.rejects(host.consume(runner,review));
      continue;
    }
    assert.equal((await host.consume(runner,review)).result,sequence===1?'PASS':'REJECT');
    await assert.rejects(host.consume(runner,review));
    await assert.rejects(host.infer(runner,key));
  }
  assert.equal(calls,4);
});
