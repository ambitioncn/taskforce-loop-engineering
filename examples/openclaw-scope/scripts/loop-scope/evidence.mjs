// Use the exact upstream predicate, without modifying the installed package.
export const coreHash='e8f53d020047080a58eb100fe62d5b411c9d26a1fac71fc5e5d8324231ae4bd6';
export function evidenceErrors(cp,valid){
 const v=cp.verification;
 if(['blocked','needs_human_input'].includes(cp.status)||valid(v))return [];
 const bad=Array.isArray(v)?v.flatMap((entry,i)=>valid([entry])?[]:[i]):[];
 return ['verification: expected nonempty successful native evidence'+(bad.length?'; invalid indexes (zero-based): '+bad.join(', '):'')];
}
