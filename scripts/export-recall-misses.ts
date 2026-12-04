import {readFile,writeFile,mkdir,realpath} from 'node:fs/promises';
import {resolve,relative,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {evaluationCases} from './recall-evaluation.js';

// Turns reported recall misses into an evaluation suite. Input is the JSON printed by
//   wrangler d1 execute DB --remote --json --command "SELECT miss_id,payload,returned,reported_at FROM missed_recalls ORDER BY reported_at,miss_id"
// The suite holds private questions and paths, so it may only be written inside ignored work/.
const row=z.object({miss_id:z.string().min(1),payload:z.string().min(1),returned:z.string().nullable().optional(),reported_at:z.string().min(1)}).passthrough();
const report=z.object({query:z.string().min(1),expected:z.array(z.string().min(1)).min(1),answer:z.array(z.string().min(1)).optional(),note:z.string().optional()}).passthrough();
const d1Output=z.union([z.array(z.object({results:z.array(row)}).passthrough()).min(1),z.array(row)]);

export function missesToCases(input:unknown){
 const parsed=d1Output.parse(input),first=parsed[0];
 const rows=(first&&'results' in first?(parsed as {results:z.infer<typeof row>[]}[]).flatMap(batch=>batch.results):parsed as z.infer<typeof row>[]);
 if(!rows.length)throw Error('No recall misses to export');
 return evaluationCases.parse(rows.map(r=>{
  const v=report.parse(JSON.parse(r.payload));
  return {id:r.miss_id,query:v.query,origin:'reported recall miss '+r.reported_at,
   // Every reported record is required; each phrase of the answer is one required fact.
   expected:v.expected.map(path=>[path]),...(v.answer?{answer:v.answer.map(phrase=>[phrase])}:{}),
   ...(v.note?{note:v.note}:{}),returnedAtReport:r.returned?z.array(z.string()).parse(JSON.parse(r.returned)):null};
 }));
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),option=(key:string)=>{const i=args.indexOf(key);return i<0?undefined:args[i+1];};
 const inArg=option('--in'),outArg=option('--out');
 if(!inArg||!outArg)throw Error('Usage: export-recall-misses.ts --in D1_JSON --out work/CASES_JSON');
 const out=resolve(outArg),privateRoot=resolve('work');
 const inside=(root:string,path:string)=>{const rel=relative(root,path);return !!rel&&!rel.startsWith('..')&&!rel.startsWith('/');};
 if(!inside(privateRoot,out))throw Error('Suites must stay inside ignored work/');
 await mkdir(dirname(out),{recursive:true});
 if(!inside(await realpath(privateRoot),join(await realpath(dirname(out)),out.split(/[\\/]/).at(-1)!)))throw Error('Suite parent escapes work/');
 const cases=missesToCases(JSON.parse(await readFile(resolve(inArg),'utf8')));
 await writeFile(out,JSON.stringify(cases,null,2),{flag:'wx',mode:0o600});
 const stillMissed=cases.filter(c=>{const returned=(c as {returnedAtReport?:string[]|null}).returnedAtReport;return !returned||c.expected.some(group=>!group.some(path=>returned.includes(path)));}).length;
 console.log(JSON.stringify({cases:cases.length,missedAtReport:stillMissed,withAnswer:cases.filter(c=>c.answer).length,out}));
}
