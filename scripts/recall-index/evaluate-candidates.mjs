import {readFile,writeFile,copyFile,stat,realpath,mkdir,chmod} from 'node:fs/promises';
import {constants} from 'node:fs';
import {resolve,relative,dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createPrototypeIndex,definitionId} from './prototype.mjs';
import {evaluationCases} from '../recall-evaluation.ts';

const args=process.argv.slice(2),get=key=>args[args.indexOf(key)+1];
if(!['--snapshot','--cases','--out','--clock'].every(key=>args.includes(key)))throw Error('Required: --snapshot --cases --clock --out');
const input=await realpath(resolve(get('--snapshot'))),out=resolve(get('--out')),work=await realpath(resolve('work'));
const inside=path=>{const rel=relative(work,path);return !!rel&&!rel.startsWith('..')&&!rel.startsWith('/');};
if(!inside(out))throw Error('Private output must remain in ignored work');
await mkdir(dirname(out),{recursive:true});if(!inside(await realpath(dirname(out))))throw Error('Output parent escapes work');
for(const suffix of ['-wal','-journal'])try{if((await stat(input+suffix)).size)throw Error('Snapshot has a pending journal');}catch(error){if(error.code!=='ENOENT')throw error;}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceHash=sha(await readFile(input)),caseBytes=await readFile(resolve(get('--cases'))),cases=evaluationCases.parse(JSON.parse(caseBytes.toString('utf8')));
const original=new DatabaseSync(input,{readOnly:true});try{for(const table of ['notes','index_meta','personal_memory','shared_activity'])original.prepare(`SELECT * FROM ${table} LIMIT 0`).all();}finally{original.close();}
const copy=out+'.sqlite';await copyFile(input,copy,constants.COPYFILE_EXCL);await chmod(copy,0o600);
if(sha(await readFile(copy))!==sourceHash)throw Error('Copied snapshot differs from the sealed input');
const db=new DatabaseSync(copy);
try{
 const canonicalFingerprint=()=>sha(JSON.stringify([
  db.prepare('SELECT * FROM notes ORDER BY path').all(),db.prepare('SELECT * FROM index_meta ORDER BY key').all(),
  db.prepare('SELECT * FROM personal_memory ORDER BY vault,memory_id').all(),db.prepare('SELECT * FROM shared_activity ORDER BY vault,event_id').all(),
  db.prepare('SELECT * FROM memory_views ORDER BY vault,topic').all(),
 ]));
 const canonicalBefore=canonicalFingerprint();
 const root=db.prepare("SELECT value FROM index_meta WHERE key='root'").get()?.value;if(typeof root!=='string')throw Error('Missing snapshot root');
 const index=createPrototypeIndex(db);let processed=0;
 for(let i=0;i<1000;i++){const step=index.advance();processed+=step.committed;if(!step.attempted)break;if(i===999)throw Error('Index did not converge');}
 const path=c=>c.kind==='note'?c.id:c.kind==='memory'?`Agent共享/个人记忆/事件/${c.id}.md`:`Agent共享/活动记录/${c.id}.md`;
 const rows=cases.map(c=>{
  const result=index.lookupCandidates(root,c.query,{mode:'timeline'});if(result.status!=='ready')throw Error('Index is not ready');
  const found=new Set(result.candidates.map(path));
  return {id:c.id,candidates:result.candidates.length,requiredGroups:c.expected.length,foundGroups:c.expected.filter(group=>group.some(p=>found.has(p))).length};
 });
 if(sha(await readFile(input))!==sourceHash)throw Error('Original snapshot changed');
 if(canonicalFingerprint()!==canonicalBefore)throw Error('Indexing changed canonical records in the copy');
 const report={protocol:'coarse-index-candidates-v2',scope:'All-history candidate inclusion only; no final ranking, constrained scope matrix, live citations, answers or total cost evaluated.',
  identity:{sourceSha256:sourceHash,casesSha256:sha(caseBytes),annotationClock:get('--clock'),definitionId,canonicalBefore},processed,
  documents:db.prepare('SELECT kind,COUNT(*) AS n FROM recall_doc GROUP BY kind').all(),
  allRequiredGroupsPresent:rows.filter(r=>r.foundGroups===r.requiredGroups).length,cases:rows.length,rows};
 await writeFile(out,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
 console.log(JSON.stringify({protocol:report.protocol,cases:rows.length,allRequiredGroupsPresent:report.allRequiredGroupsPresent,processed,documents:report.documents,scope:report.scope}));
}finally{db.close();}
