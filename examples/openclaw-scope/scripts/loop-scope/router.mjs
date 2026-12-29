import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
export const shared='agent-tasks', base='runtime/loops/', registry=base+'.scope-v1';
const digest=s=>createHash('sha256').update(s).digest('hex');
const list=p=>{try{return fs.readdirSync(p).sort()}catch(e){if(e.code==='ENOENT')return [];throw e}};
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
export function atomic(file,value){const tmp=file+'.'+randomUUID();fs.writeFileSync(tmp,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});fs.renameSync(tmp,file)}
export function lock(name,seconds=0){
 fs.mkdirSync(registry,{recursive:true,mode:0o700});
 const fd=fs.openSync(registry+'/'+name,fs.constants.O_CREAT|fs.constants.O_RDWR|fs.constants.O_NOFOLLOW,0o600);
 const p=spawnSync('flock',['-E','75','-w',String(seconds),'3'],{stdio:['ignore','ignore','inherit',fd]});
 if(p.status===0)return fd;
 fs.closeSync(fd);if(p.status!==75)throw Error('flock unavailable');return null;
}
export function trusted(dir){
 if(!/^projects\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(dir))return false;
 try{
 for(const p of ['projects',dir]){const st=fs.lstatSync(p);if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&2)||fs.realpathSync(p)!==path.resolve(p))return false}
 return ['README.md','package.json','pyproject.toml','Cargo.toml','go.mod','.git'].some(m=>{const st=fs.lstatSync(dir+'/'+m,{throwIfNoEntry:false});return st?.uid===process.getuid()&&!(st.mode&2)&&(st.isFile()||(m==='.git'&&st.isDirectory()))});
 }catch{return false}
}
export function identify(message){
 const s=message.replaceAll(process.cwd()+'/projects/','projects/');
 if(/\.\.|\\|%[a-f0-9]{2}|:\/\//i.test(s))return null;
 if(/(?:^|[\s\x60'"(：:，、（\p{Script=Han}])(?:\/|~\/|(?!(?:\.\/)?projects\/)[A-Za-z0-9_.-]+\/)/u.test(s))return null;
 const matches=[...s.matchAll(/(?:^|[\s`'"(：:，、（\p{Script=Han}])(?:\.\/)?(projects\/[A-Za-z0-9][A-Za-z0-9._-]*)(?=\/|$|[\s`'",;:)，。：；、）])/gu)];
 const dirs=new Set(matches.map(m=>m[1]));
 if(dirs.size!==1||matches.length!==s.split('projects/').length-1)return null;
 const [dir]=dirs;if(!trusted(dir))return null;
 for(const m of matches){let p=dir;for(const part of s.slice(m.index+m[0].length).match(/^\/[^\s`'",;:)，。：；、）]*/u)?.[0].split('/').slice(1)??[]){p+='/'+part;if(fs.lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink())return null}}
 return dir;
}
export const key=dir=>'scope-'+digest(dir).slice(0,24);
export function queues(){return [shared,...list(registry).filter(x=>/^scope-[0-9a-f]{24}\.json$/.test(x)).map(x=>x.slice(0,-5))]}
export function scope(q){if(q===shared)return null; if(!/^scope-[0-9a-f]{24}$/.test(q))throw Error('unknown queue');const {dir}=read(registry+'/'+q+'.json');if(!trusted(dir)||key(dir)!==q)throw Error('untrusted queue binding '+q);return dir}
export function config(q){const file='configs/loops/queues/'+shared+'.json';if(q===shared)return file;
 scope(q);const c=read(file);if(c.queue!==shared||c.workerRuntime!=='openclaw'||c.dispatcher!=='node scripts/loops/openclaw-loop-dispatch.mjs'||c.progress||c.worktree)throw Error('review changed shared policy');
 const f=registry+'/'+q+'.config.json';atomic(f,{...c,queue:q});return f;
}
// Preserve both languages regardless of the installer's display language.
const amendmentCue = /继续(?:当前|这个)?\s*loop|给(?:当前|这个)?\s*loop\s*(?:补充|增加|加)|补充当前\s*loop|\b(?:continue|amend|add\s+(?:this\s+)?amendment\s+to)\s+(?:the\s+)?(?:current\s+)?loop\b/iu;
const queueOnlyCue = /只入队|只排队|暂不执行|不立即执行|\b(?:(?:en)?queue\s+(?:this|it)\s+only|only\s+queue\s+(?:this|it)|do\s+not\s+(?:run|execute)\s+(?:this|it)\s+(?:yet|now))\b/iu;
export function routeControls(message,relay) {
 const text=message.normalize('NFKC');
 return {amendment:amendmentCue.test(text),queueOnly:relay||queueOnlyCue.test(text)};
}
// Feishu rich text escapes hyphens. Decode only the identifiers of a LOOP
// reply so its queue can be found; the CLI still receives the original text.
export function replyIds(message,channel){
 return channel==='feishu'?message.replace(/^\s*LOOP[ \t]+(?:(?:ITEM|CHANGE|CR)[ \t]+)?\S+/i,ids=>ids.replaceAll('\\-','-')):message;
}
export function choose(message,source,amend,relay){
 const all=queues(), unique=qs=>{if(qs.length>1)throw Error('ambiguous queue; specify task');return qs[0]??shared};
 if(relay||/^\s*LOOP\s+(ITEM|CHANGE)\b/i.test(message))return shared;
 const gate=message.trim().match(/^LOOP\s+([\w.-]+):([\w.-]+)\s/i);
 if(gate)return unique(all.filter(q=>fs.existsSync(base+q+'/human-input/gates/'+gate[1]+'.'+gate[2]+'.json')));
 const id=digest(JSON.stringify([...source,null]));const binding=registry+'/delivery-'+id;
 if(fs.existsSync(binding))return read(binding).queue;
 const known=all.filter(q=>fs.existsSync(base+q+'/route-receipts/'+id+'.json'));
 if(known.length)return unique(known);
 const dir=identify(message);let q=dir?key(dir):shared;
 if(amend||/^(?:Use Loop Engineering|走\s*loop)\s*[:：]\s*(?:Replace current loop|替换当前任务)\s*[:：]/iu.test(message.trim())){
 const active=all.filter(k=>['active','inbox','waiting'].some(sub=>{const p=base+k+'/'+sub+'/';return list(p).filter(x=>x.endsWith('.json')).some(x=>{let t;try{t=read(p+x)}catch(e){if(e.code==='ENOENT')return false;throw e}return ['channel','target','account'].every((f,i)=>t.source?.[f]===source[i])})}));
 // Never redirect an explicit project to a different conversation task.
 if(!dir&&message.includes('projects/'))throw Error('ambiguous or untrusted project for task update');
 if(dir&&active.length&&!active.includes(q))throw Error('project does not match the current conversation task');
 if(!dir&&active.length)q=unique(active);
 else if(!dir&&fs.existsSync(registry+'/last-'+digest(JSON.stringify(source.slice(0,3)))))q=read(registry+'/last-'+digest(JSON.stringify(source.slice(0,3)))).queue;
 }
 if(q!==shared&&!all.includes(q)){if(fs.existsSync(base+q))throw Error('unregistered queue collision');atomic(registry+'/'+q+'.json',{dir})}
 scope(q);atomic(binding,{queue:q});return q;
}
export function remember(source,q){atomic(registry+'/last-'+digest(JSON.stringify(source.slice(0,3))),{queue:q})}
export function conflict(q){return q!==shared&&fs.existsSync(base+shared+'/paused.json')||queues().some(k=>k!==q&&fs.existsSync(base+k+'/queue.lock'))}
