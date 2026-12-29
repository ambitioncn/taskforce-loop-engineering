// Edit the pinned core in memory as it loads, wherever its parts live. Every
// anchor must match its exact count across all parts, checked before any part
// loads, so an unreviewed upstream change stops the process.
import {readFileSync} from 'node:fs';
// Node 24 synchronous loader.
import {registerHooks} from 'node:module';
import {createHash} from 'node:crypto';
const digest=data=>createHash('sha256').update(data).digest('hex');
const escape=name=>name.replace(/[$]/g,'\\$&');
export function adaptCore({coreParts},{edits=[],imports='',uses=[]}){
 const parts=coreParts.map(part=>{
  const text=readFileSync(part.file,'utf8');
  if(digest(text)!==part.hash)throw Error('Loop core changed: '+part.file);
  return {...part,original:text,text,edited:false};
 });
 for(const [anchor,replacement,count=1] of edits){
  if(parts.reduce((n,p)=>n+p.text.split(anchor).length-1,0)!==count)throw Error('Loop adapter drift: '+anchor);
  for(const p of parts)if(p.text.includes(anchor)){p.text=p.text.replaceAll(anchor,()=>replacement);p.edited=true}
 }
 const definedIn={};
 for(const name of uses){
  const definition=new RegExp('^(export )?(?:async )?function '+escape(name)+'\\(','m');
  const owners=parts.filter(p=>definition.test(p.original));
  if(owners.length!==1)throw Error('Loop adapter drift: '+name);
  const [owner]=owners;definedIn[name]=owner.url;
  if(!definition.exec(owner.original)[1]){owner.text+='\nexport {'+name+'};';owner.changed=true}
  // Edited code may call a helper its own part does not import.
  const word=new RegExp('\\b'+escape(name)+'\\b');
  const imported=new RegExp('^import\\s[^;]*\\b'+escape(name)+'\\b[^;]*;','m');
  for(const p of parts)if(p!==owner&&p.edited&&word.test(p.text)&&!imported.test(p.original))
   p.text='import {'+name+'} from '+JSON.stringify(owner.url)+';\n'+p.text;
 }
 for(const p of parts)if(p.edited&&imports)p.text=imports+'\n'+p.text;
 const byUrl=new Map(parts.map(p=>[p.url,p]));
 const hooks=registerHooks({load(url,ctx,next){
  const mod=next(url,ctx),p=byUrl.get(url);if(!p)return mod;
  if(digest(mod.source)!==p.hash)throw Error('Loop core changed: '+p.file);
  return p.edited||p.changed?{...mod,source:p.text}:mod;
 }});
 return {definedIn,deregister:()=>hooks.deregister()};
}
