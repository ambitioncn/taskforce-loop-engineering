export function evidenceErrors(cp,valid){
 const v=cp.verification;
 if(['blocked','needs_human_input'].includes(cp.status)||valid(v))return [];
 const bad=Array.isArray(v)?v.flatMap((entry,i)=>valid([entry])?[]:[i]):[];
 return ['verification: expected nonempty successful native evidence'+(bad.length?'; invalid indexes (zero-based): '+bad.join(', '):'')];
}
