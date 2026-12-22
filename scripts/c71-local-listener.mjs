// Staging only. No system integration, public socket or production trust roots.
import tls from 'node:tls';
import {constants} from 'node:crypto';
import {readFile,lstat} from 'node:fs/promises';
import {once} from 'node:events';
import {createReviewIdentityHost} from '../lib/review-identity-provider.mjs';
export async function listen(home){
  process.umask(0o077);
  const host=await createReviewIdentityHost(home);
  await host.reap();
  const read=async n=>{
    const file=home+'/'+n, s=await lstat(file);
    if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)||s.size>65536) throw Error('unsafe');
    return readFile(file);
  };
  async function allowed(s){
    const pins=JSON.parse(await read('pins.json'));
    return s.authorized&&!s.isSessionReused()&&Array.isArray(pins)&&
      pins.includes(s.getPeerCertificate().fingerprint256);
  }
  const server=tls.createServer({ca:await read('ca.crt'),cert:await read('server.crt'),
    key:await read('server.key'),minVersion:'TLSv1.3',requestCert:true,rejectUnauthorized:true,
    handshakeTimeout:3000,secureOptions:constants.SSL_OP_NO_TICKET},async s=>{
    s.on('error',()=>s.destroy());
    s.setTimeout(5000,()=>s.destroy());
    const deadline=setTimeout(()=>s.destroy(),70000);
    s.once('close',()=>clearTimeout(deadline));
    try {
      if(!await allowed(s)) return s.destroy();
      let data=Buffer.alloc(0);
      for await(const part of s.iterator({destroyOnReturn:false})){
        if(data.length+part.length>1048576) throw Error();
        data=Buffer.concat([data,part]);
        const end=data.indexOf(10);
        if(end<0) continue;
        if(end!==data.length-1||!await allowed(s)||s.destroyed) throw Error();
        s.setTimeout(0);
        const msg=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(data));
        let response;
        if(msg.op==='probe') response='authenticated';
        else if(msg.op==='consume') response=await host.consume(s,msg.event);
        else if(msg.op==='infer') response=await host.infer(s,msg.key);
        else throw Error();
        s.end(JSON.stringify({response})+'\n');
        return;
      }
      s.destroy();
    } catch {s.destroy()}
  });
  server.maxConnections=8;
  server.listen(home+'/host.sock');
  await once(server,'listening');
  let busy=false;
  const timer=setInterval(async()=>{
    if(busy)return;
    busy=true;
    try{await host.reap()}catch{process.exit(1)}finally{busy=false}
  },2000);
  server.once('close',()=>clearInterval(timer));
  return server;
}
