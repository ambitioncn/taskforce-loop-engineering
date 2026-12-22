import {listen} from './c71-local-listener.mjs';
import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {X509Certificate} from 'node:crypto';
import tls from 'node:tls';
import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
process.umask(0o077);
const home=await mkdtemp('/tmp/c71-'), read=n=>readFile(home+'/'+n),
 put=(n,v)=>writeFile(home+'/'+n,JSON.stringify(v));
let server;
try{
 await mkdir(home+'/ledger');
 await put('model.json',{model:'disabled'});
 const openssl=args=>execFileSync('/usr/bin/openssl',args.split(' '),{cwd:home,stdio:'ignore'});
 openssl('req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=TestCA -days 1 -out ca.crt -keyout ca.key');
 for(const n of ['server','client']){
   openssl('req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost -out '+n+'.csr -keyout '+n+'.key');
   openssl('x509 -req -in '+n+'.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -out '+n+'.crt');
 }
 const ca=await read('ca.crt'),cert=await read('client.crt'),key=await read('client.key');
 await put('pins.json',[new X509Certificate(cert).fingerprint256]);
 const file='ledger/'+'1'.repeat(64)+'.json';
 await put(file,{next:'review',expires:1,reviewer:'fixture'});
 server=await listen(home);
 const released=JSON.parse(await read(file)).releasedAt;
 assert.ok(released);
 const call=(credentials,msg={op:'probe'})=>new Promise(resolve=>{
   const s=tls.connect({ca,servername:'localhost',path:home+'/host.sock',...credentials},()=>s.write(JSON.stringify(msg)+'\n'));
   let data='';
   s.setTimeout(3000,()=>s.destroy());
   s.on('data',b=>data+=b).on('error',()=>s.destroy()).on('close',()=>resolve(data));
 });
 assert.equal(await call({}),'');
 assert.match(await call({cert,key}),/authenticated/);
 assert.equal(await call({cert,key},{op:'infer',key:'1'.repeat(64)}),'');
 await put('pins.json',[]);
 assert.equal(await call({cert,key}),'');
 const second=file.replaceAll('1','2');
 await put(second,{next:'dispatch',expires:1,reviewer:'fixture2'});
 await pause(2400);
 assert.ok(JSON.parse(await read(second)).releasedAt);
 assert.equal(JSON.parse(await read(file)).releasedAt,released);
 console.log('PASS mTLS, missing cert denied, ungranted inference denied, pin removal denied, startup and periodic reap, idempotence');
}finally{server?.close();await rm(home,{recursive:true,force:true})}
