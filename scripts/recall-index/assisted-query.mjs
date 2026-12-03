import {candidateTerms,queryTerms} from '../../src/recall-query.ts';

// Frozen-corpus diagnostic only. Scope, scores, limits and excerpts remain unchanged.
export function assistedCandidateQuery(sql,bindings,candidates){
 const kind=sql.includes('AS lexical FROM personal_memory m')?'memory':sql.includes('AS lexical FROM shared_activity a')?'activity':sql.includes('WITH candidates AS MATERIALIZED')?'note':null;
 if(!kind)return null;
 const anchor=kind==='memory'?'FROM personal_memory m WHERE ':kind==='activity'?'FROM shared_activity a WHERE ':'FROM notes WHERE ';
 if(sql.split(anchor).length!==2)throw Error('Candidate query shape changed');
 const column=kind==='memory'?'m.memory_id':kind==='activity'?'a.event_id':'notes.path';
 const ids=candidates.filter(c=>c.kind===kind).map(c=>c.id);
 // The lexical token placeholder precedes the WHERE gate. Keep that binding first.
 return {sql:sql.replace(anchor,anchor+`${column} IN (SELECT value FROM json_each(?)) AND `),bindings:[bindings[0],JSON.stringify(ids),...bindings.slice(1)],kind};
}

export function retrievalPlanQuestion(serializedTokens,question){
 const queries=[question,'职业 工作 简历 成果','生活 旅行 创作 选择 决定'];
 const query=queries.find(q=>JSON.stringify(candidateTerms(queryTerms(q)).sort((a,b)=>b.weight-a.weight).slice(0,128))===serializedTokens);
 if(!query)throw Error('Unknown retrieval plan; diagnostic must be updated before use');
 return query;
}
