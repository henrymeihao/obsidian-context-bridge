export type ReadStage = 'operation' | 'serialization' | 'recall_prepare' | 'memory_sql' | 'activity_sql' | 'episode_sql'
 | 'freshness_sql' | 'notes_sql' | 'heads_sql' | 'score_candidates' | 'excerpt_sql' | 'view_conflicts_sql'
 | 'response_assembly' | 'project_catalog_sql' | 'filename_sql';

export class ReadFailure extends Error {
 constructor(readonly stage:ReadStage,cause:unknown){super('Read failed.',{cause});}
}

function isBusy(error:unknown){
 for(let depth=0;depth<4&&error instanceof Error;depth++,error=error.cause){
  if(/\b(?:SQLITE_BUSY|SQLITE_LOCKED)\b|database is locked|overloaded|too many requests/i.test(error.message))return true;
 }
 return false;
}

export async function retryOnBusy<T>(action:()=>Promise<T>,delaysMs=[50,150,350]):Promise<T>{
 for(let attempt=0;;attempt++)try{return await action();}
 catch(error){
  if(!isBusy(error)||attempt>=delaysMs.length)throw error;
  await new Promise(resolve=>setTimeout(resolve,delaysMs[attempt]));
 }
}

export async function readStage<T>(stage:ReadStage,action:()=>Promise<T>,delaysMs?:number[]):Promise<T>{
 try{return await retryOnBusy(action,delaysMs);}
 catch(error){throw error instanceof ReadFailure?error:new ReadFailure(stage,error);}
}

type ReadErrorCategory='database'|'serialization'|'timeout'|'webdav'|'invalid_data'|'configuration'|'scope'|'unknown';
type ReadErrorReason='busy'|'timeout'|'reset'|'missing_table'|'invalid_json'|'too_large'|'unknown';

export function readErrorCategory(error:unknown,stage:ReadStage):ReadErrorCategory{
 if(stage==='serialization')return 'serialization';
 if(stage.endsWith('_sql'))return 'database';
 for(let depth=0;depth<4&&error instanceof Error;depth++,error=error.cause){
  if(/\bD1_ERROR\b/.test(error.message))return 'database';
  if(error.name==='TimeoutError'||error.name==='AbortError')return 'timeout';
  if(/^WebDAV read failed \(\d{3}\)\.$/.test(error.message))return 'webdav';
  if(error instanceof SyntaxError)return 'invalid_data';
  if(error.message==='Memory database/vault unavailable.'||error.message==='WebDAV is not configured.'||error.message==='Note full-text index is not configured.')return 'configuration';
  if(error.message==='Note path is outside the permitted vault.'||error.message==='Note is outside the read allowlist.')return 'scope';
 }
 return 'unknown';
}

export function readErrorReason(error:unknown):ReadErrorReason{
 for(let depth=0;depth<4&&error instanceof Error;depth++,error=error.cause){
  if(/\b(?:SQLITE_BUSY|SQLITE_LOCKED)\b|database is locked|overloaded|too many requests/i.test(error.message))return 'busy';
  if(/time limit|timed out|timeout/i.test(error.message)||error.name==='TimeoutError')return 'timeout';
  if(/\bD1_RESET\b|D1 reset/i.test(error.message))return 'reset';
  if(/no such table/i.test(error.message))return 'missing_table';
  if(/malformed JSON/i.test(error.message))return 'invalid_json';
  if(/\bSQLITE_TOOBIG\b|row.*(?:too large|size limit)/i.test(error.message))return 'too_large';
 }
 return 'unknown';
}

type Diagnostic={event:'read_failure';reference:string;stage:ReadStage;category:ReadErrorCategory;reason:ReadErrorReason};

export async function readToolResult(action:()=>Promise<unknown>,report:(event:Diagnostic)=>void=event=>console.warn(JSON.stringify(event))){
 let stage:ReadStage='operation';
 try{
  const value=await action();stage='serialization';
  return {content:[{type:'text' as const,text:JSON.stringify(value)}]};
 }catch(error){
  if(error instanceof ReadFailure)stage=error.stage;
  const diagnostic:Diagnostic={event:'read_failure',reference:crypto.randomUUID(),stage,category:readErrorCategory(error,stage),reason:readErrorReason(error)};
  report(diagnostic);
  return {isError:true,content:[{type:'text' as const,text:`Read unavailable. Retry after checking the connection. Reference: ${diagnostic.reference}; category: ${diagnostic.category}; stage: ${stage}; reason: ${diagnostic.reason}.`}],_meta:{read_error:diagnostic}};
 }
}
