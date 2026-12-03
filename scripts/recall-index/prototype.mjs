import {normalizeRecallText,queryTerms} from '../../src/recall-query.ts';
import {createHash} from 'node:crypto';
import {compileScope,scopeWords,scopeAtom} from './scope.mjs';

const mirrorPrefixes=['Agent共享/活动记录/','Agent共享/项目/','Agent共享/个人记忆/事件/','Agent共享/个人记忆/主题/'];
const permittedNote=column=>`NOT (${column}='Agent共享/最近动态.md' OR ${mirrorPrefixes.map(p=>`${column} LIKE '${p}%'`).join(' OR ')})`;
const noteRoot="COALESCE((SELECT value FROM index_meta WHERE key='root'),'')";
const sources=[
 {kind:'note',table:'notes',root:()=>noteRoot,id:p=>`${p}.path`,changed:'OLD.content IS NOT NEW.content OR OLD.path IS NOT NEW.path OR OLD.indexed_at IS NOT NEW.indexed_at',
  query:`SELECT path AS id,path AS title,'' AS summary,content AS body,indexed_at AS version FROM notes WHERE path=? AND ${noteRoot}=? AND ${permittedNote('path')}`},
 {kind:'memory',table:'personal_memory',root:p=>`${p}.vault`,id:p=>`${p}.memory_id`,changed:'OLD.payload IS NOT NEW.payload OR OLD.topic IS NOT NEW.topic OR OLD.vault IS NOT NEW.vault OR OLD.memory_id IS NOT NEW.memory_id OR OLD.fingerprint IS NOT NEW.fingerprint',
  query:`SELECT memory_id AS id,topic AS title,json_extract(payload,'$.summary') AS summary,json_extract(payload,'$.summary')||' '||COALESCE(json_extract(payload,'$.context'),'') AS body,fingerprint AS version FROM personal_memory WHERE memory_id=? AND vault=?`},
 {kind:'activity',table:'shared_activity',root:p=>`${p}.vault`,id:p=>`${p}.event_id`,changed:'OLD.payload IS NOT NEW.payload OR OLD.project IS NOT NEW.project OR OLD.vault IS NOT NEW.vault OR OLD.event_id IS NOT NEW.event_id OR OLD.fingerprint IS NOT NEW.fingerprint',
  query:`SELECT event_id AS id,project||' '||json_extract(payload,'$.task_name')||' '||json_extract(payload,'$.project_name') AS title,json_extract(payload,'$.summary') AS summary,json_extract(payload,'$.summary')||' '||COALESCE(json_extract(payload,'$.details'),'') AS body,fingerprint AS version FROM shared_activity WHERE event_id=? AND vault=?`},
];
const key=(s,p)=>`json_array(${s.root(p)},'${s.kind}',${s.id(p)})`;
const eligible=(s,p)=>s.kind==='note'?permittedNote(s.id(p)):'1';
const enqueue=(s,p,op,where='WHERE 1')=>`INSERT INTO recall_change(key,root,kind,id,seq,op)
 SELECT ${key(s,p)},${s.root(p)},'${s.kind}',${s.id(p)},seq,'${op}' FROM recall_control ${where}
 ON CONFLICT(key) DO UPDATE SET seq=excluded.seq,op=excluded.op;`;
const rootEnqueue=(p,op)=>`INSERT INTO recall_change(key,root,kind,id,seq,op)
 SELECT json_array(${p}.value,'note',path),${p}.value,'note',path,seq,'${op}' FROM notes CROSS JOIN recall_control WHERE ${permittedNote('path')}
 ON CONFLICT(key) DO UPDATE SET seq=excluded.seq,op=excluded.op;`;

export const indexSchema=[
 `CREATE TABLE IF NOT EXISTS recall_control(singleton INTEGER PRIMARY KEY CHECK(singleton=1),seq INTEGER NOT NULL,target TEXT NOT NULL)`,
 `INSERT OR IGNORE INTO recall_control VALUES(1,0,'')`,
 `CREATE TABLE IF NOT EXISTS recall_change(key TEXT PRIMARY KEY,root TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,seq INTEGER NOT NULL,op TEXT NOT NULL)`,
 `CREATE INDEX IF NOT EXISTS recall_change_root ON recall_change(root,seq)`,
 `CREATE TABLE IF NOT EXISTS recall_doc(key TEXT PRIMARY KEY,root TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,seq INTEGER NOT NULL,normalizer TEXT NOT NULL,source_version TEXT NOT NULL)`,
 `CREATE INDEX IF NOT EXISTS recall_doc_root ON recall_doc(root,normalizer)`,
 `CREATE TABLE IF NOT EXISTS recall_chunk(chunk_id INTEGER PRIMARY KEY,doc_key TEXT NOT NULL,field TEXT NOT NULL,ordinal INTEGER NOT NULL,text TEXT NOT NULL,atoms TEXT NOT NULL,UNIQUE(doc_key,field,ordinal))`,
 `CREATE VIRTUAL TABLE IF NOT EXISTS recall_atoms USING fts5(atoms, tokenize='ascii')`,
 `CREATE TRIGGER IF NOT EXISTS recall_doc_delete BEFORE DELETE ON recall_doc BEGIN DELETE FROM recall_chunk WHERE doc_key=OLD.key; END`,
 `CREATE TRIGGER IF NOT EXISTS recall_chunk_insert AFTER INSERT ON recall_chunk BEGIN INSERT INTO recall_atoms(rowid,atoms) VALUES(NEW.rowid,NEW.atoms); END`,
 `CREATE TRIGGER IF NOT EXISTS recall_chunk_delete AFTER DELETE ON recall_chunk BEGIN DELETE FROM recall_atoms WHERE rowid=OLD.rowid; END`,
 `CREATE TRIGGER IF NOT EXISTS recall_chunk_update AFTER UPDATE ON recall_chunk WHEN OLD.atoms IS NOT NEW.atoms BEGIN UPDATE recall_atoms SET atoms=NEW.atoms WHERE rowid=OLD.rowid; END`,
 ...sources.flatMap(s=>[
  `CREATE TRIGGER IF NOT EXISTS recall_${s.kind}_insert AFTER INSERT ON ${s.table} WHEN ${eligible(s,'NEW')} BEGIN UPDATE recall_control SET seq=seq+1; ${enqueue(s,'NEW','upsert')} END`,
  `CREATE TRIGGER IF NOT EXISTS recall_${s.kind}_delete AFTER DELETE ON ${s.table} WHEN ${eligible(s,'OLD')} BEGIN UPDATE recall_control SET seq=seq+1; ${enqueue(s,'OLD','delete')} END`,
  `CREATE TRIGGER IF NOT EXISTS recall_${s.kind}_update AFTER UPDATE ON ${s.table} WHEN (${s.changed}) AND (${eligible(s,'OLD')} OR ${eligible(s,'NEW')}) BEGIN UPDATE recall_control SET seq=seq+1; ${enqueue(s,'NEW','upsert')} ${enqueue(s,'OLD','delete',`WHERE ${key(s,'OLD')}<>${key(s,'NEW')}`)} END`,
 ]),
 `CREATE TRIGGER IF NOT EXISTS recall_root_insert AFTER INSERT ON index_meta WHEN NEW.key='root' BEGIN UPDATE recall_control SET seq=seq+1; ${rootEnqueue('NEW','upsert')} END`,
 `CREATE TRIGGER IF NOT EXISTS recall_root_update AFTER UPDATE ON index_meta WHEN NEW.key='root' AND OLD.value IS NOT NEW.value BEGIN UPDATE recall_control SET seq=seq+1; ${rootEnqueue('OLD','delete')} ${rootEnqueue('NEW','upsert')} END`,
 `CREATE TRIGGER IF NOT EXISTS recall_root_delete AFTER DELETE ON index_meta WHEN OLD.key='root' BEGIN UPDATE recall_control SET seq=seq+1; ${rootEnqueue('OLD','delete')} END`,
];

export function sourceAtoms(text,{literal=false}={}){
 const normalized=literal?text.replace(/[A-Z]/g,c=>c.toLowerCase()):normalizeRecallText(text),atoms=new Set();
 for(const c of normalized)if(!/\s/u.test(c))atoms.add('c'+c.codePointAt(0).toString(16));
 for(const word of normalized.match(/[a-z0-9]+/g)||[])if(word.length<=128)atoms.add('w'+word);
 for(const run of normalized.match(/[\p{Script=Han}]+/gu)||[]){
  const chars=[...run];for(let i=0;i<chars.length-1;i++)atoms.add('h'+chars[i].codePointAt(0).toString(16)+'z'+chars[i+1].codePointAt(0).toString(16));
 }
 return [...atoms].sort().join(' ');
}

export function queryAtoms(query){
 const terms=queryTerms(query),result=new Set();
 for(const raw of [...terms.exact,...terms.expanded,...terms.groups.flat(),...terms.grams]){
  const term=normalizeRecallText(raw),han=term.match(/[\p{Script=Han}]+/u)?.[0];
  if(han){const chars=[...han];result.add(chars.length>1?'h'+chars[0].codePointAt(0).toString(16)+'z'+chars[1].codePointAt(0).toString(16):'c'+chars[0].codePointAt(0).toString(16));continue;}
  const word=(term.match(/[a-z0-9]+/g)||[]).sort((a,b)=>b.length-a.length)[0];
  if(word&&word.length<=128){result.add('w'+word);continue;}
  const c=[...term].find(c=>! /\s/u.test(c));if(c)result.add('c'+c.codePointAt(0).toString(16));
 }
 return [...result];
}

function transaction(db,work){db.exec('BEGIN IMMEDIATE');try{const result=work();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}

export const rowBudget=1_000_000;
export function rowBytes(values){return values.reduce((sum,v)=>sum+(typeof v==='string'?new TextEncoder().encode(v).length:8),0);}
function validateRow(values){if(rowBytes(values)>rowBudget)throw Error('Derived row exceeds its byte budget');return values;}
export function sourceQuery(job){
 const source=sources.find(s=>s.kind===job.kind);if(!source)throw Error('Unknown canonical source kind');
 return {sql:source.query,bindings:[job.id,job.root]};
}
export function backfillStatements(normalizer){
 return sources.map(s=>{const p='s',root=s.root(p),id=s.id(p);return {sql:`INSERT INTO recall_change(key,root,kind,id,seq,op)
  SELECT json_array(${root},'${s.kind}',${id}),${root},'${s.kind}',${id},seq,'upsert' FROM ${s.table} s CROSS JOIN recall_control
  WHERE ${eligible(s,p)} AND (SELECT target FROM recall_control)=?
  ON CONFLICT(key) DO UPDATE SET seq=excluded.seq,op=excluded.op`,bindings:[normalizer]};});
}
export function* fieldChunks(field,text,{literal=false,size=32768}={}){
 let chars=[],ordinal=0;
 for(const c of text){
  chars.push(c);
  if(chars.length===size){const value=chars.join('');yield {field,ordinal:ordinal++,text:value,atoms:sourceAtoms(value,{literal})};chars=chars.slice(-128);}
 }
 if(chars.length>128||!ordinal){const value=chars.join('');yield {field,ordinal,text:value,atoms:sourceAtoms(value,{literal})};}
}

export function publicationStatements(job,source,normalizer){
 const guard="EXISTS(SELECT 1 FROM recall_change WHERE key=? AND seq=?) AND (SELECT target FROM recall_control)=?";
 const condition=[job.key,job.seq,normalizer],statements=[];
 if(source){
  if([source.title,source.summary,source.body,source.version].some(v=>typeof v!=='string'))throw Error('Invalid source projection');
  statements.push({sql:`INSERT INTO recall_doc(key,root,kind,id,seq,normalizer,source_version) SELECT ?,?,?,?,?,?,? WHERE ${guard}
   ON CONFLICT(key) DO UPDATE SET seq=excluded.seq,normalizer=excluded.normalizer,source_version=excluded.source_version`,
   bindings:[...validateRow([job.key,job.root,job.kind,job.id,job.seq,normalizer,source.version]),...condition]});
  statements.push({sql:`DELETE FROM recall_chunk WHERE doc_key=? AND ${guard}`,bindings:[job.key,...condition]});
  const add=(field,ordinal,text,atoms)=>statements.push({sql:`INSERT INTO recall_chunk(doc_key,field,ordinal,text,atoms) SELECT ?,?,?,?,? WHERE ${guard}`,bindings:[...validateRow([job.key,field,ordinal,text,atoms]),...condition]});
  for(const field of ['title','summary','body'])for(const c of fieldChunks(field,normalizeRecallText(source[field])))if(c.text)add(field,c.ordinal,c.text,c.atoms);
  // Normalization can remove literal terms still used by canonical SQL, e.g. 阶段.
  // Smaller raw chunks bound atoms for high-cardinality Unicode text; no duplicate body is stored.
  for(const c of fieldChunks('literal',source.title+'\n'+source.body,{literal:true,size:8192}))if(c.atoms)add(c.field,c.ordinal,'',c.atoms);
  const words=scopeWords(source.title+'\n'+source.body);for(let start=0;start<words.length;start+=400)add('scope',start/400,'',words.slice(start,start+400).join(' '));
 }else statements.push({sql:`DELETE FROM recall_doc WHERE key=? AND ${guard}`,bindings:[job.key,...condition]});
 statements.push({sql:'DELETE FROM recall_change WHERE key=? AND seq=? AND (SELECT target FROM recall_control)=?',bindings:condition});
 return statements;
}

export const definitionId=createHash('sha256').update(JSON.stringify([
 normalizeRecallText.toString(),sourceAtoms.toString(),queryAtoms.toString(),fieldChunks.toString(),scopeWords.toString(),scopeAtom.toString(),publicationStatements.toString(),rowBudget,sources.map(s=>s.query),indexSchema,createPrototypeIndex.toString(),
])).digest('hex');

export function candidateLookup(root,query,options={},normalizer=definitionId){
 const scope=compileScope(query,options),atoms=queryAtoms(query);
 if(!atoms.length)return null;
 return {sql:`WITH scope AS MATERIALIZED (SELECT json(?) AS v),readiness AS MATERIALIZED (
  SELECT (SELECT target FROM recall_control)=? AND NOT EXISTS(SELECT 1 FROM recall_change WHERE root=?) AS ready)
  SELECT 0 AS marker,ready,NULL AS key,NULL AS kind,NULL AS id FROM readiness
  UNION ALL SELECT DISTINCT 1,1,d.key,d.kind,d.id FROM recall_atoms f JOIN recall_chunk c ON c.rowid=f.rowid JOIN recall_doc d ON d.key=c.doc_key CROSS JOIN readiness r CROSS JOIN scope x
  WHERE r.ready=1 AND f.atoms MATCH ? AND d.root=? AND d.normalizer=? AND ${scope.predicate}`,
  bindings:[scope.json,normalizer,root,atoms.map(a=>'"'+a+'"').join(' OR '),root,normalizer]};
}

// Local candidate-index prototype only. Scope, final ranking and citations stay with the read engine.
export function createPrototypeIndex(db,{normalizer=definitionId,replace}={}){
 const exists=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recall_control'").get();
 const target=exists?db.prepare('SELECT target FROM recall_control').get()?.target:null;
 if(target===null||target===''||target!==normalizer&&target===replace)transaction(db,()=>{
  for(const row of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND (tbl_name IN ('recall_doc','recall_chunk') OR name IN ('recall_note_insert','recall_note_update','recall_note_delete','recall_memory_insert','recall_memory_update','recall_memory_delete','recall_activity_insert','recall_activity_update','recall_activity_delete','recall_root_insert','recall_root_update','recall_root_delete'))").all()){
   if(!/^[a-z0-9_]+$/.test(row.name))throw Error('Invalid owned trigger name');db.prepare(`DROP TRIGGER ${row.name}`).run();
  }
  const old=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recall_doc'").get();
  const chunks=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recall_chunk'").get();
  if(old&&db.prepare('PRAGMA table_info(recall_doc)').all().map(c=>c.name).join(',')!=='key,root,kind,id,seq,normalizer,source_version'||chunks&&db.prepare('PRAGMA table_info(recall_chunk)').all().map(c=>c.name).join(',')!=='chunk_id,doc_key,field,ordinal,text,atoms'){
   db.exec('DROP TABLE IF EXISTS recall_atoms; DROP TABLE IF EXISTS recall_chunk; DROP TABLE recall_doc');
  }
  for(const sql of indexSchema){const name=sql.match(/^CREATE TRIGGER IF NOT EXISTS ([a-z0-9_]+)/)?.[1];if(name)db.prepare(`DROP TRIGGER IF EXISTS ${name}`).run();}
  for(const sql of indexSchema)db.prepare(sql).run();
  if(!db.prepare("UPDATE recall_control SET target=?,seq=seq+1 WHERE target='' OR target=?").run(normalizer,replace??null).changes)return;
  for(const statement of backfillStatements(normalizer))db.prepare(statement.sql).run(...statement.bindings);
 });
 const projection=job=>{
  const plan=sourceQuery(job),row=db.prepare(plan.sql).get(...plan.bindings);
  if(row&&[row.title,row.summary,row.body].some(v=>typeof v!=='string'))throw Error('Invalid canonical source projection');
  return row;
 };
 return {
  pending(root){return db.prepare('SELECT COUNT(*) AS n FROM recall_change WHERE root=?').get(root).n;},
  advance({limit=64,beforeCommit=()=>{}}={}){
   const jobs=db.prepare('SELECT * FROM recall_change ORDER BY seq,key LIMIT ?').all(limit);let committed=0;
   for(const job of jobs){
    const source=projection(job),statements=publicationStatements(job,source,normalizer);
    beforeCommit(job);
    transaction(db,()=>{
     let last;for(const statement of statements)last=db.prepare(statement.sql).run(...statement.bindings);
     committed+=last.changes;
    });
   }
   return {attempted:jobs.length,committed};
  },
  lookupCandidates(root,query,options={}){
   const plan=candidateLookup(root,query,options,normalizer);
   if(db.prepare('SELECT target FROM recall_control').get()?.target!==normalizer)return {status:'pending',candidates:[]};
   if(!plan)return {status:'unsupported',candidates:[]};
   const rows=db.prepare(plan.sql).all(...plan.bindings);
   const marker=rows.find(r=>r.marker===0);
   return marker.ready?{status:'ready',candidates:rows.filter(r=>r.marker===1)}:{status:'pending',candidates:[]};
  },
 };
}
