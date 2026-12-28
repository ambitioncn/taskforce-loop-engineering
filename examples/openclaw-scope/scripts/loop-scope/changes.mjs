import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
const hash=buf=>createHash('sha256').update(buf).digest('hex');
export const digest=files=>hash(JSON.stringify(Object.entries(files).sort(([a],[b])=>a.localeCompare(b,'zh-CN'))));
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const under=(p,d)=>p.startsWith(d+path.sep);
const diff=(a,b)=>[...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>a[k]!==b[k]).sort();
export function product(rel,outputs){
 const parts=rel.split('/');
 return parts.some(x=>['runtime','evidence'].includes(x))||(parts.includes('dist')&&!outputs.has(rel));
}
export function baseline(file,memory){
 const read=p=>{
  if(!fs.lstatSync(p).isFile()||fs.realpathSync(p)!==p)throw Error('unsafe baseline '+p);
  return fs.readFileSync(p);
 };
 const a=read(file),b=read(file.replace(/\.work-before\.json$/,'.scope-before.json'));
 if(!a.equals(b))throw Error('baseline copies disagree');
 const parsed=JSON.parse(a);
 if(memory&&!isDeepStrictEqual(parsed,JSON.parse(JSON.stringify(memory))))throw Error('baseline differs from runner memory');
 return parsed;
}
export function compare(root,dir,b,a,{legacyReadOnly=false}={}){
 if(a?.version!==2||(!legacyReadOnly&&b?.version!==2))throw Error('incomplete observation: need v2 source and product inventories');
 if(dir!==null&&(!/^projects\/[A-Za-z0-9._-]+$/.test(dir)||path.relative(root,path.resolve(root,dir))!==dir))throw Error('invalid scope');
 const allowed=path.resolve(root,dir||'.');
 for(const s of [b,a]){
  if(s?.complete!==true||s.dir!==dir||!s.files||!s.outside||s.digest!==digest(s.files))throw Error('incomplete or corrupt observation');
  if(!Number.isSafeInteger(s.count)||s.count<Object.keys(s.files).length+Object.keys(s.outside).length||!Number.isSafeInteger(s.bytes)||s.bytes<0)throw Error('invalid observation counters');
  if(s.version===2){
   if(!Array.isArray(s.outputs)||s.auxDigest!==hash(JSON.stringify([s.dir,s.outputs,s.outside,s.products]))||s.count!==Object.keys(s.files).length+Object.keys(s.outside).length+Object.keys(s.products).length)throw Error('invalid auxiliary inventory');
  }else if(s.version!==undefined||s.products!==undefined||s.outputs!==undefined||s.auxDigest!==undefined)throw Error('unsupported observation');
  const outputs=new Set(s.outputs);
  for(const [kind,map] of Object.entries({files:s.files,outside:s.outside,products:s.products??{}})){
   if(typeof map!=='object'||Array.isArray(map))throw Error('invalid inventory '+kind);
   for(const [p,h] of Object.entries(map)){
    const expected=!under(p,allowed)?'outside':product(path.relative(root,p),outputs)?'products':'files';
    if(!under(p,root)||path.resolve(p)!==p||kind!==expected||!hex(h))throw Error('invalid '+kind+' entry '+p);
   }
  }
 }
 if(!isDeepStrictEqual(b.outputs??[],a.outputs??[]))throw Error('output policy changed');
 const changed=diff(b.files,a.files),violations=diff(b.outside,a.outside);
 const products=b.products?diff(b.products,a.products):null;
 const productDelta=Object.fromEntries((products??[]).map(p=>[path.relative(root,p),{before:b.products[p]??null,after:a.products[p]??null}]));
 return {changed,violations,products,productDelta,
  files_changed:changed.map(p=>path.relative(root,p))};
}
export function claims(root,dir,task,delta,cp,outputs=[]){
 const errors=[],expected=new Set(delta.files_changed),seen=new Set(),allowed=path.resolve(root,dir||'.'),explicit=new Set(outputs);
 const exact=n=>typeof n==='string'&&n&&n.trim()===n&&!/[\\\x00-\x1f]/.test(n)&&path.relative(root,path.resolve(root,n))===n&&under(path.resolve(root,n),root);
 if(!Array.isArray(cp.files_changed))errors.push('files_changed: expected array of exact workspace-relative paths');
 else for(const n of cp.files_changed){
  if(!exact(n)||!under(path.resolve(root,n),allowed))errors.push('files_changed: noncanonical or out-of-scope '+JSON.stringify(n));
  else if(product(n,explicit))errors.push('files_changed: artifact, use artifact_evidence with SHA256: '+n);
  else if(seen.has(n))errors.push('files_changed: duplicate '+n);
  else if(!expected.has(n))errors.push('files_changed: no observed change for '+n);
  seen.add(n);
 }
 for(const n of expected)if(!seen.has(n))errors.push('files_changed: omitted '+n);
 const required=new Map(Object.entries(delta.productDelta??{}));
 if(cp.artifact_evidence!==undefined){
  if(!Array.isArray(cp.artifact_evidence))errors.push('artifact_evidence: expected array');
  else for(const item of cp.artifact_evidence){
   const n=item?.path;
   try{
    if(!exact(n)||seen.has(n)||!product(n,explicit))throw Error('invalid path, duplicate or SHA256');
    seen.add(n);
    const p=path.resolve(n.startsWith('runtime/')?process.cwd():root,n);
    if(n.startsWith('runtime/')?!under(p,path.join(task,'evidence')):!under(p,allowed))throw Error('out-of-scope');
    const change=required.get(n);
    if(item.deleted===true){
     if(!change||change.after!==null||change.before!==item.before_fingerprint||Object.keys(item).length!==3)throw Error('unverified deletion');
     if(fs.lstatSync(p,{throwIfNoEntry:false}))throw Error('deleted path still exists');
     required.delete(n);continue;
    }
    if(!hex(item.sha256)||Object.keys(item).length!==2)throw Error('expected path and SHA256');
    if(fs.realpathSync(p)!==p||!fs.lstatSync(p).isFile())throw Error('expected regular file without symlinks');
    const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{
     const h=createHash('sha256'),bound=createHash('sha256').update('file:'),buf=Buffer.allocUnsafe(262144);let k;
     const st=fs.fstatSync(fd,{bigint:true});
     if(!st.isFile()||st.size>2n**31n)throw Error('unbounded artifact');
     while((k=fs.readSync(fd,buf))){h.update(buf.subarray(0,k));bound.update(buf.subarray(0,k))}
     if(change&&bound.digest('hex')!==change.after)throw Error('artifact changed after scan');
     if(h.digest('hex')!==item.sha256||!isDeepStrictEqual(st.ctimeNs,fs.lstatSync(p,{bigint:true}).ctimeNs))throw Error('SHA256 mismatch or unstable file');
    }finally{fs.closeSync(fd)}
    required.delete(n);
   }catch(e){errors.push('artifact_evidence: '+JSON.stringify(n)+' '+e.message)}
  }
 }
 for(const n of required.keys())errors.push('artifact_evidence: omitted '+n);
 return errors;
}
