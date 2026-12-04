import {z} from 'zod';

const labels=z.object({
 corpus:z.array(z.string().min(1)).min(1),
 relevance:z.record(z.string(),z.number().int().min(0).max(2)),
}).strict().refine(v=>new Set(v.corpus).size===v.corpus.length&&Object.keys(v.relevance).length===v.corpus.length&&v.corpus.every(id=>id in v.relevance),'Relevance labels must cover the complete, unique corpus')
 .refine(v=>Object.values(v.relevance).some(value=>value>0),'At least one relevant source is required');
const returned=z.array(z.string().min(1)).refine(v=>new Set(v).size===v.length,'Duplicate retrieved IDs');
type Attempt={status:'returned';ids:string[]}|{status:'error';message:string};

// Separate from required-source coverage: precision requires exhaustive relevance labels.
export function scoreRetrievalQuality(input:z.input<typeof labels>,attempt:Attempt,k=5){
 const gold=labels.parse(input);
 if(!Number.isInteger(k)||k<1)throw Error('k must be a positive integer');
 const empty={precisionAtK:0,recallAtK:0,ndcgAtK:0,reciprocalRank:0,top1Correct:false};
 if(attempt.status==='error')return {...empty,error:'invocation_error'};
 const parsed=returned.safeParse(attempt.ids);
 if(!parsed.success)return {...empty,error:'invalid_ranking'};
 if(parsed.data.some(id=>!(id in gold.relevance)))return {...empty,error:'unjudged_source'};
 const ids=parsed.data.slice(0,k),grades=ids.map(id=>gold.relevance[id]);
 const positives=Object.values(gold.relevance).filter(value=>value>0).length;
 const gain=(values:number[])=>values.reduce((sum,grade,index)=>sum+(2**grade-1)/Math.log2(index+2),0);
 const ideal=Object.values(gold.relevance).sort((a,b)=>b-a).slice(0,k);
 const first=grades.findIndex(grade=>grade>0);
 return {
  precisionAtK:grades.filter(grade=>grade>0).length/Math.min(k,gold.corpus.length),
  recallAtK:grades.filter(grade=>grade>0).length/positives,
  ndcgAtK:gain(grades)/gain(ideal),reciprocalRank:first<0?0:1/(first+1),
  top1Correct:(grades[0]||0)===Math.max(...Object.values(gold.relevance)),error:null,
 };
}

export function summarizeRetrievalQuality(rows:ReturnType<typeof scoreRetrievalQuality>[]){
 const average=(key:'precisionAtK'|'recallAtK'|'ndcgAtK'|'reciprocalRank')=>rows.length?rows.reduce((sum,row)=>sum+row[key],0)/rows.length:0;
 return {protocol:'exhaustive-relevance-atk-v1',cases:rows.length,errors:rows.filter(row=>row.error).length,
  precisionAtK:average('precisionAtK'),recallAtK:average('recallAtK'),ndcgAtK:average('ndcgAtK'),
  reciprocalRank:average('reciprocalRank'),top1Accuracy:rows.length?rows.filter(row=>row.top1Correct).length/rows.length:0};
}
