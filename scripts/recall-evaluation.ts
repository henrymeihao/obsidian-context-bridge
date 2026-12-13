import {z} from 'zod';

const nonempty=z.string().min(1);
export const evaluationCases=z.array(z.object({
 id:nonempty,query:nonempty,origin:nonempty,
 expected:z.array(z.array(nonempty).min(1)).min(1),
 // Optional annotations. relevant: every other source that is acceptable for this question; listing it
 // (even empty) declares the relevance labels complete. answer: phrases the returned excerpts must contain,
 // one group per required fact, alternatives inside a group.
 relevant:z.array(nonempty).optional(),
 // wordings: alternative wordings a calling assistant supplied with the question.
 wordings:z.array(nonempty).max(8).optional(),
 answer:z.array(z.array(nonempty).min(1)).min(1).optional(),
}).passthrough()).min(1).refine(rows=>new Set(rows.map(r=>r.id)).size===rows.length,'Case IDs must be unique');
export type EvaluationCase=z.infer<typeof evaluationCases>[number];
const source=z.object({path:nonempty,startLine:z.number().int().positive(),endLine:z.number().int().positive()})
 .refine(v=>v.endLine>=v.startLine,'Invalid source range');
const hit=z.object({id:nonempty,kind:nonempty,type:nonempty,summary:z.string(),source,context:z.string().optional(),context_source:source.optional(),vault_synced:z.boolean().nullable().optional()}).passthrough();
const returned=z.object({matches:z.array(hit),candidate_truncated:z.boolean().optional(),routing:z.unknown().optional(),source_verifications:z.array(z.object({path:nonempty}).passthrough()).optional()}).passthrough();
export type EvaluationHit=z.infer<typeof hit>;
export type ReturnedEvidence=z.infer<typeof returned>;
export type EvaluationAttempt={status:'returned';result:unknown}|{status:'error';message:string};
export type Provenance='verified'|'invalid'|'unverified';
export type Verify=(evidence:EvaluationHit,result:ReturnedEvidence)=>Provenance;
export type ScoredCase={
 id:string;outcome:'full'|'partial'|'zero'|'error';coverageAt5:number;
 // Additive to evidence-groups-at5-v1: position of the first expected source, share of returned
 // sources labelled relevant, and share of answer phrases present in the returned excerpts.
 firstRank:number|null;precisionAt5:number|null;answerSupportAt5:number|null;
 error:string|null;candidateTruncated:boolean;hits:EvaluationHit[];
 provenance:Provenance[];routing:unknown;attempt:EvaluationAttempt;
};

export function scoreCase(question:EvaluationCase,attempt:EvaluationAttempt,verify?:Verify):ScoredCase{
 const empty={id:question.id,outcome:'error' as const,coverageAt5:0,firstRank:null,precisionAt5:null,answerSupportAt5:question.answer?0:null,error:attempt.status==='error'?attempt.message:'Invalid tool response',candidateTruncated:false,hits:[],provenance:[],routing:null,attempt};
 if(attempt.status==='error')return empty;
 const parsed=returned.safeParse(attempt.result);
 if(!parsed.success)return empty;
 const result=parsed.data,hits=result.matches.slice(0,5),paths=new Set(hits.map(h=>h.source.path));
 const coverageAt5=question.expected.filter(group=>group.some(path=>paths.has(path))).length/question.expected.length;
 const expected=new Set(question.expected.flat()),first=hits.findIndex(h=>expected.has(h.source.path));
 const relevant=question.relevant?new Set([...expected,...question.relevant]):null;
 // An empty response has no noise to measure; coverage already counts it as a miss.
 const precisionAt5=relevant&&hits.length?hits.filter(h=>relevant.has(h.source.path)).length/hits.length:null;
 const fold=(text:string)=>text.normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
 const returnedText=fold(hits.map(h=>h.summary+' '+(h.context??'')).join('\n'));
 const answerSupportAt5=question.answer?question.answer.filter(group=>group.some(phrase=>returnedText.includes(fold(phrase)))).length/question.answer.length:null;
 let provenance:Provenance[];
 try{provenance=hits.map(h=>verify?verify(h,result):'unverified');}
 catch{return {...empty,error:'Source verification failed'};}
 return {id:question.id,outcome:coverageAt5===1?'full':coverageAt5>0?'partial':'zero',coverageAt5,firstRank:first<0?null:first+1,precisionAt5,answerSupportAt5,error:null,
  candidateTruncated:result.candidate_truncated??false,hits,
  provenance,routing:result.routing??null,attempt};
}

export async function evaluateQuestions(questions:EvaluationCase[],invoke:(request:{query:string;limit:5;wordings?:string[]})=>Promise<unknown>,verify?:Verify){
 const rows:ScoredCase[]=[];
 for(const question of questions){
  let attempt:EvaluationAttempt;
  try{attempt={status:'returned',result:await invoke({query:question.query,limit:5,...(question.wordings?{wordings:question.wordings}:{})})};}
  catch(error){attempt={status:'error',message:error instanceof Error?error.message:'Invocation failed'};}
  rows.push(scoreCase(question,attempt,verify));
 }
 return rows;
}

export function summarizeEvaluation(rows:ScoredCase[]){
 const provenance=rows.flatMap(row=>row.provenance);
 const mean=(values:number[])=>values.length?values.reduce((sum,v)=>sum+v,0)/values.length:null;
 const precision=rows.flatMap(r=>r.precisionAt5===null?[]:[r.precisionAt5]),answers=rows.flatMap(r=>r.answerSupportAt5===null?[]:[r.answerSupportAt5]);
 return {cases:rows.length,successful:rows.filter(r=>r.outcome!=='error').length,
  errors:rows.filter(r=>r.outcome==='error').length,
  evidenceCoverageAt5:rows.length?rows.reduce((sum,r)=>sum+r.coverageAt5,0)/rows.length:0,
  full:rows.filter(r=>r.outcome==='full').length,partial:rows.filter(r=>r.outcome==='partial').length,zero:rows.filter(r=>r.outcome==='zero').length,
  top1:rows.filter(r=>r.firstRank===1).length,top3:rows.filter(r=>r.firstRank!==null&&r.firstRank<=3).length,
  mrrAt5:mean(rows.map(r=>r.firstRank?1/r.firstRank:0))??0,
  precisionLabeledCases:precision.length,precisionAt5:mean(precision),
  answerLabeledCases:answers.length,answerSupportAt5:mean(answers),
  truncated:rows.filter(r=>r.candidateTruncated).length,
  provenanceVerified:provenance.filter(p=>p==='verified').length,
  provenanceInvalid:provenance.filter(p=>p==='invalid').length,
  provenanceUnverified:provenance.filter(p=>p==='unverified').length};
}

export function verifyExcerpt(text:string,evidence:EvaluationHit):boolean{
 const lines=text.replace(/\r\n?/g,'\n').split('\n'),s=evidence.source;
 if(!evidence.summary.trim()||s.endLine>lines.length)return false;
 const range=lines.slice(s.startLine-1,s.endLine).join('\n')+(s.endLine<lines.length?'\n':'');
 return range.includes(evidence.summary.replace(/\r\n?/g,'\n'));
}
