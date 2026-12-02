// Read-only, opt-in local corpus evaluation. Private cases/reports belong under ignored work/.
import {readFile, readdir, stat, mkdir, writeFile} from 'node:fs/promises';
import {resolve, relative, join} from 'node:path';
import {createHash} from 'node:crypto';
import {fixture} from '../test/activity-fixture.js';
import {recallMemory} from '../src/recall.js';
import {retrieveContext} from '../src/retrieval.js';

const [vaultArg,casesArg,outArg]=process.argv.slice(2);
if(!vaultArg||!casesArg||!outArg)throw new Error('Usage: tsx scripts/evaluate-consumption.ts VAULT CASES_JSON OUTPUT_JSON (private output under work/)');
const vault=resolve(vaultArg),out=resolve(outArg);
if(!relative(resolve('work'),out)||relative(resolve('work'),out).startsWith('..'))throw new Error('Output must be inside ignored work/');
type Case={id:string;query:string;origin:string;expected:string[][];focus?:string[];probes?:{query:string;focus?:string[]}[]};
type Run={variant:string;coverage:number;provenance:boolean;ms:number;candidate_truncated:boolean;routing?:unknown;hits:{path:string;line:number;score:number;excerpt:string}[]};
const cases=JSON.parse(await readFile(resolve(casesArg),'utf8')) as Case[];
if(!cases.length||cases.some(c=>!c.id||!c.query||!c.origin||!c.expected.length||c.expected.some(g=>!g.length)))throw new Error('Cases require id, query, origin and nonempty expected evidence groups');
const f=fixture(),manifest:{path:string;sha256:string}[]=[];
async function walk(dir:string){for(const entry of await readdir(dir,{withFileTypes:true})){
 if(entry.name.startsWith('.'))continue;
 const path=join(dir,entry.name);
 if(entry.isDirectory())await walk(path);
 else if(entry.isFile()&&entry.name.endsWith('.md')){
  const rel=relative(vault,path).replaceAll('\\','/'),text=await readFile(path,'utf8'),s=await stat(path);
  manifest.push({path:rel,sha256:createHash('sha256').update(text).digest('hex')});
  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(rel,text,text.toLowerCase(),Buffer.byteLength(text),s.mtime.toISOString(),null,new Date().toISOString(),'local');
 }
}}
try{
 await walk(vault);f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
 const known=new Set(manifest.map(m=>m.path));
 for(const c of cases)for(const group of c.expected)for(const path of group)if(!known.has(path))throw new Error(`Missing expected source: ${path}`);
 const results:(Case&{runs:Run[]})[]=[];
 for(const c of cases){const runs:Run[]=[];
  for(const [variant,extra] of [['unfocused',{}],['focused',{focus:c.focus}]] as const){
   const start=performance.now(),r=await recallMemory(f.env,{query:c.query,limit:5,...extra});
   const paths=r.matches.map(h=>h.source.path),coverage=c.expected.filter(group=>group.some(p=>paths.includes(p))).length/c.expected.length;
   const provenance=r.matches.every(h=>{const row=f.sql.prepare('SELECT content FROM notes WHERE path=?').get(h.source.path) as {content:string};return !!h.summary&&row.content.replace(/\r\n?/g,'\n').split('\n')[h.source.startLine-1]?.includes(h.summary);});
   runs.push({variant,coverage,provenance,ms:Math.round(performance.now()-start),candidate_truncated:r.candidate_truncated,hits:r.matches.map(h=>({path:h.source.path,line:h.source.startLine,score:h.score,excerpt:h.summary}))});
  }
  if(c.probes?.length){
   const start=performance.now(),bundles=[];let truncated=false;
   for(const probe of c.probes){const r=await recallMemory(f.env,{...probe,limit:5});bundles.push(r.matches);truncated ||= r.candidate_truncated;}
   // Round-robin across independently motivated questions; do not score using expected paths.
   const seen=new Set<string>(),hits=[];
   for(let rank=0;rank<5;rank++)for(const bundle of bundles){const h=bundle[rank];if(h&&!seen.has(h.id)){seen.add(h.id);hits.push(h);}}
   const selected=hits.slice(0,5),paths=selected.map(h=>h.source.path);
   runs.push({variant:'planned',coverage:c.expected.filter(g=>g.some(p=>paths.includes(p))).length/c.expected.length,
    provenance:selected.every(h=>{const row=f.sql.prepare('SELECT content FROM notes WHERE path=?').get(h.source.path) as {content:string};return !!h.summary&&row.content.replace(/\r\n?/g,'\n').split('\n')[h.source.startLine-1]?.includes(h.summary);}),ms:Math.round(performance.now()-start),candidate_truncated:truncated,hits:selected.map(h=>({path:h.source.path,line:h.source.startLine,score:h.score,excerpt:h.summary}))});
  }else runs.push({...runs[1],variant:'planned'});
  {
   const start=performance.now();
   const reader=(async(url:any,init?:RequestInit)=>{
    if(new URL(url).origin!=='https://dav.jianguoyun.com'||(init?.method&&init.method!=='GET'))throw Error('Only isolated fixture GET is permitted');
    const path=decodeURIComponent(new URL(url).pathname).replace('/dav/fixture/','');
    const row=f.sql.prepare('SELECT content FROM notes WHERE path=?').get(path) as {content:string}|undefined;
    return row?new Response(row.content,{headers:{etag:'local-snapshot'}}):new Response(null,{status:404});
   }) as typeof fetch;
   // No per-case focus, probes or expected paths are supplied to the automatic router.
   const r=await retrieveContext(f.env,{query:c.query,limit:5},reader),paths=r.matches.map(h=>h.source.path);
   runs.push({variant:'automatic',coverage:c.expected.filter(g=>g.some(p=>paths.includes(p))).length/c.expected.length,
    provenance:r.matches.every(h=>{const row=f.sql.prepare('SELECT content FROM notes WHERE path=?').get(h.source.path) as {content:string};const lines=row.content.replace(/\r\n?/g,'\n').split('\n');const original=lines.slice(h.source.startLine-1,h.source.endLine).join('\n')+(lines.length>h.source.endLine?'\n':'');return !!h.summary&&original.includes(h.summary);}),
    ms:Math.round(performance.now()-start),candidate_truncated:r.candidate_truncated,routing:r.routing,hits:r.matches.map(h=>({path:h.source.path,line:h.source.startLine,score:h.score,excerpt:h.summary}))});
  }
  results.push({...c,runs});
 }
 const metrics=['unfocused','focused','planned','automatic'].map(variant=>{const rows=results.map(c=>c.runs.find(r=>r.variant===variant)!);return {variant,evidenceCoverageAt5:rows.reduce((s,r)=>s+r.coverage,0)/rows.length,fullyCovered:rows.filter(r=>r.coverage===1).length,cases:rows.length,provenance:rows.every(r=>r.provenance)};});
 await mkdir(resolve(out,'..'),{recursive:true});
 await writeFile(out,JSON.stringify({scope:'Local Markdown snapshot only, not production D1 Memory/Activity or implicit client behavior. Curated evidence coverage is not answer accuracy. Focus is supplied by the case author, not automatically inferred. No production writes.',manifest,results,metrics},null,2));
 console.log(JSON.stringify({notes:manifest.length,metrics,out}));
}finally{f.sql.close();}
