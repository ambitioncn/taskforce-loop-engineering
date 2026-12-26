// Local diagnostics only. Preserve explicit id validation and subsystem rules.
import {registerHooks} from 'node:module';
import {createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {coreHash} from './evidence.mjs';
const core=new URL('../lib/core.mjs',pathToFileURL(realpathSync(process.argv[1]))).href;
registerHooks({load(url,context,next){
 const mod=next(url,context);
 if(url!==core)return mod;
 const source=Buffer.from(mod.source).toString();
 const anchor='entry.isDirectory() && runtimeQueueDir(entry.name, dir)';
 if(createHash('sha256').update(source).digest('hex')!==coreHash || source.split(anchor).length!==2)
   throw Error('Review Loop diagnostic adapter for upstream drift');
 return {...mod,source:source.replace(anchor,"!entry.name.startsWith('.') && "+anchor)};
}});
