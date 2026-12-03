import {readFile,writeFile,mkdir,realpath} from 'node:fs/promises';
import {resolve,dirname,relative,join} from 'node:path';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {answerCaseSchema,providedSourceSchema,scoreGroundedAnswer,summarizeGroundedAnswers} from './answer-evaluation.js';

const args=process.argv.slice(2),option=(key:string)=>{const n=args.indexOf(key);return n<0?undefined:args[n+1];};
const casesPath=option('--cases'),attemptsPath=option('--attempts'),providedPath=option('--provided'),outPath=option('--out');
if(!casesPath||!attemptsPath||!providedPath||!outPath)throw Error('Required: --cases --attempts --provided --out');
const root=await realpath(resolve('work')),out=resolve(outPath);
const inside=(path:string)=>{const rel=relative(root,path);return !!rel&&!rel.startsWith('..')&&!rel.startsWith('/');};
if(!inside(out))throw Error('Private answer reports must stay in ignored work');
await mkdir(dirname(out),{recursive:true});
if(!inside(join(await realpath(dirname(out)),out.split(/[\\/]/).at(-1)!)))throw Error('Report parent escapes work');
const unique=<T extends {id:string}>(rows:T[])=>new Set(rows.map(r=>r.id)).size===rows.length;
const caseSchema=z.array(answerCaseSchema).min(1).refine(unique,'Duplicate case IDs');
const attemptSchema=z.array(z.object({id:z.string().min(1),attempt:z.discriminatedUnion('status',[
 z.object({status:z.literal('answered'),answer:z.unknown()}).strict(),z.object({status:z.literal('error'),message:z.string()}).strict(),
])}).strict()).refine(unique,'Duplicate attempt IDs');
const sourcesSchema=z.array(z.object({id:z.string().min(1),sources:providedSourceSchema}).strict()).refine(unique,'Duplicate evidence IDs');
const [caseBytes,attemptBytes,sourceBytes]=await Promise.all([readFile(resolve(casesPath)),readFile(resolve(attemptsPath)),readFile(resolve(providedPath))]);
const cases=caseSchema.parse(JSON.parse(caseBytes.toString('utf8'))),attempts=attemptSchema.parse(JSON.parse(attemptBytes.toString('utf8'))),provided=sourcesSchema.parse(JSON.parse(sourceBytes.toString('utf8')));
const known=new Set(cases.map(c=>c.id));
if([...attempts,...provided].some(r=>!known.has(r.id)))throw Error('Record ID is absent from the frozen suite');
const rows=cases.map(expected=>scoreGroundedAnswer({expected,
 attempt:attempts.find(a=>a.id===expected.id)?.attempt??{status:'error',message:'No invocation recorded'},
 provided:provided.find(p=>p.id===expected.id)?.sources??[],
}));
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const metrics=summarizeGroundedAnswers(rows);
await writeFile(out,JSON.stringify({scope:'Annotated answer replay. It trusts frozen facts and supplied excerpt verification; no model was invoked by this command.',
 identity:{casesSha256:sha(caseBytes),attemptsSha256:sha(attemptBytes),providedSha256:sha(sourceBytes)},metrics,rows},null,2),{flag:'wx',mode:0o600});
console.log(JSON.stringify({metrics,scope:'Replay only; not a new model run'}));
if(metrics.passed!==metrics.cases)process.exitCode=1;
