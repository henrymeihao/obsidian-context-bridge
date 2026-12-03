import {z} from 'zod';

const id=z.string().min(1);
const value=z.union([z.string(),z.number().finite(),z.boolean()]);
const citation=z.object({path:id,startLine:z.number().int().positive(),endLine:z.number().int().positive()}).strict()
 .refine(v=>v.endLine>=v.startLine,'Invalid citation range');
const claim=z.discriminatedUnion('status',[
 z.object({id,status:z.literal('unknown')}).strict(),
 z.object({id,status:z.literal('asserted'),value,citations:z.array(citation).min(1)}).strict(),
]);
const fact=z.discriminatedUnion('status',[
 z.object({id,status:z.literal('unknown')}).strict(),
 z.object({id,status:z.literal('asserted'),value,support:z.array(citation).min(1)}).strict(),
]);
export const answerCaseSchema=z.object({id,query:id,facts:z.array(fact).min(1)}).strict()
 .refine(v=>new Set(v.facts.map(f=>f.id)).size===v.facts.length,'Duplicate fact IDs');
export const structuredAnswerSchema=z.object({claims:z.array(claim)}).strict()
 .refine(v=>new Set(v.claims.map(c=>c.id)).size===v.claims.length,'Duplicate claim IDs');
export type AnswerCase=z.infer<typeof answerCaseSchema>;
export type AnswerAttempt={status:'answered';answer:unknown}|{status:'error';message:string};

// A separate annotated-fact protocol. It does not change evidence-groups-at5-v1
// and is not a natural-language entailment judge or a model-quality measurement.
export function scoreAnswer(input:AnswerCase,attempt:AnswerAttempt){
 const expected=answerCaseSchema.parse(input);
 const parsed=attempt.status==='answered'?structuredAnswerSchema.safeParse(attempt.answer):null;
 if(!parsed?.success)return {id:expected.id,passed:false,correct:0,required:expected.facts.length,errors:[attempt.status==='error'?'invocation_error':'invalid_answer'],coverage:0};
 const claims=parsed.data.claims,errors:string[]=[];
 for(const c of claims)if(!expected.facts.some(f=>f.id===c.id))errors.push(`unannotated_claim:${c.id}`);
 let correct=0;
 for(const f of expected.facts){
  const c=claims.find(c=>c.id===f.id);
  if(!c){errors.push(`missing_claim:${f.id}`);continue;}
  if(f.status==='unknown'){
   if(c.status==='unknown')correct++;else errors.push(`unsupported_assertion:${f.id}`);
   continue;
  }
  if(c.status!=='asserted'||c.value!==f.value){errors.push(`wrong_fact:${f.id}`);continue;}
  const covers=(a:z.infer<typeof citation>,b:z.infer<typeof citation>)=>a.path===b.path&&a.startLine<=b.startLine&&a.endLine>=b.endLine;
  if(!f.support.some(s=>c.citations.some(r=>covers(r,s)))||c.citations.some(r=>!f.support.some(s=>covers(r,s)))){
   errors.push(`unsupported_citation:${f.id}`);continue;
  }
  correct++;
 }
 return {id:expected.id,passed:!errors.length&&correct===expected.facts.length,correct,required:expected.facts.length,errors,coverage:correct/expected.facts.length};
}

export function summarizeAnswers(rows:ReturnType<typeof scoreAnswer>[]){
 return {protocol:'annotated-answer-claims-v1',cases:rows.length,passed:rows.filter(r=>r.passed).length,
  caseAccuracy:rows.length?rows.filter(r=>r.passed).length/rows.length:0,
  invocationErrors:rows.filter(r=>r.errors.includes('invocation_error')).length,
  claimCoverage:rows.length?rows.reduce((sum,r)=>sum+r.coverage,0)/rows.length:0};
}

export const providedSourceSchema=z.array(citation.extend({verifiedQuote:z.boolean()}).strict());
export type ProvidedSources=z.infer<typeof providedSourceSchema>;

// A separate protocol: known facts still require citations inside verified, supplied excerpts.
export function scoreGroundedAnswer({expected,attempt,provided}:{expected:AnswerCase;attempt:AnswerAttempt;provided:ProvidedSources}){
 const sources=providedSourceSchema.parse(provided),base=scoreAnswer(expected,attempt);
 const parsed=attempt.status==='answered'?structuredAnswerSchema.safeParse(attempt.answer):null;
 if(!parsed?.success)return {...base,protocol:'provided-grounded-claims-v2'};
 const errors=[...base.errors],bad=new Set<string>();
 for(const claim of parsed.data.claims){
  if(claim.status!=='asserted')continue;
  if(claim.citations.some(c=>!sources.some(s=>s.verifiedQuote&&s.path===c.path&&s.startLine<=c.startLine&&s.endLine>=c.endLine))){
   bad.add(claim.id);errors.push(`unprovided_citation:${claim.id}`);
  }
 }
 const alreadyWrong=(id:string)=>['unannotated_claim','missing_claim','unsupported_assertion','wrong_fact','unsupported_citation'].some(code=>base.errors.includes(`${code}:${id}`));
 const removed=expected.facts.filter(f=>bad.has(f.id)&&!alreadyWrong(f.id)).length;
 const correct=base.correct-removed;
 return {...base,protocol:'provided-grounded-claims-v2',passed:base.passed&&bad.size===0,correct,coverage:correct/base.required,errors};
}

export function summarizeGroundedAnswers(rows:ReturnType<typeof scoreGroundedAnswer>[]){
 return {...summarizeAnswers(rows),protocol:'provided-grounded-claims-v2'};
}
