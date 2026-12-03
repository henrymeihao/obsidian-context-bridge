import {createHash,randomUUID} from 'node:crypto';
import {indexSchema,definitionId,sourceQuery,backfillStatements,publicationStatements,candidateLookup} from './prototype.mjs';

const schemaId=createHash('sha256').update(JSON.stringify(indexSchema)).digest('hex');
const prepared=(db,plan)=>db.prepare(plan.sql).bind(...plan.bindings);

// Experimental D1 adapter. Initialization is for a separately authorized fresh test DB.
// An incompatible schema is rejected rather than migrated or dropped here.
export async function initializeD1Index(db,{normalizer=definitionId,replace}={}){
 const layout=await db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'recall_*'").all();
 const exists=layout.results.some(row=>row.name==='recall_control');
 if(!exists&&layout.results.length)throw Error('Index schema requires a separately verified migration');
 if(!exists)await db.batch([
  ...indexSchema.map(sql=>db.prepare(sql)),
  db.prepare('CREATE TABLE IF NOT EXISTS recall_schema_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),identity TEXT NOT NULL)'),
  db.prepare('INSERT OR IGNORE INTO recall_schema_identity VALUES(1,?)').bind(schemaId),
  db.prepare('CREATE TABLE IF NOT EXISTS recall_activation(token TEXT PRIMARY KEY)'),
 ]);
 const identity=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recall_schema_identity'").first();
 if(!identity||await db.prepare('SELECT identity FROM recall_schema_identity WHERE singleton=1').first('identity')!==schemaId)throw Error('Index schema requires a separately verified migration');
 const target=await db.prepare('SELECT target FROM recall_control WHERE singleton=1').first('target');
 if(target===normalizer)return;
 const token=randomUUID();
 const backfill=backfillStatements(normalizer).map(plan=>({sql:plan.sql.replace('ON CONFLICT(key)',"AND EXISTS(SELECT 1 FROM recall_activation WHERE token=?) ON CONFLICT(key)"),bindings:[...plan.bindings,token]}));
 await db.batch([
  db.prepare("UPDATE recall_control SET target=?,seq=seq+1 WHERE target='' OR target=?").bind(normalizer,replace??null),
  db.prepare('INSERT INTO recall_activation SELECT ? WHERE changes()=1').bind(token),
  ...backfill.map(plan=>prepared(db,plan)),
  db.prepare('DELETE FROM recall_activation WHERE token=?').bind(token),
 ]);
 if(await db.prepare('SELECT target FROM recall_control WHERE singleton=1').first('target')!==normalizer)throw Error('Index normalizer activation conflict');
}

export function createD1Index(db,{normalizer=definitionId}={}){
 return {
  async pending(root){return (await db.prepare('SELECT COUNT(*) AS n FROM recall_change WHERE root=?').bind(root).first()).n;},
  async advance({limit=64,beforeCommit=async()=>{}}={}){
   if(!Number.isInteger(limit)||limit<1||limit>64)throw Error('Invalid index batch limit');
   const jobs=await db.prepare('SELECT * FROM recall_change ORDER BY seq,key LIMIT ?').bind(limit).all();let committed=0;
   const metas=[];
   for(const job of jobs.results){
    const plan=sourceQuery(job),source=await prepared(db,plan).first();
    const writes=publicationStatements(job,source,normalizer);await beforeCommit(job);
    const result=await db.batch(writes.map(plan=>prepared(db,plan)));
    committed+=result.at(-1).meta.changes;metas.push(...result.map(r=>r.meta));
   }
   return {attempted:jobs.results.length,committed,metas};
  },
  async lookupCandidates(root,query,options={}){
   const plan=candidateLookup(root,query,options,normalizer);
   if(await db.prepare('SELECT target FROM recall_control WHERE singleton=1').first('target')!==normalizer)return {status:'pending',candidates:[]};
   if(!plan)return {status:'unsupported',candidates:[]};
   const result=await prepared(db,plan).all(),marker=result.results.find(r=>r.marker===0);
   return marker.ready?{status:'ready',candidates:result.results.filter(r=>r.marker===1),meta:result.meta}:{status:'pending',candidates:[],meta:result.meta};
  },
 };
}
