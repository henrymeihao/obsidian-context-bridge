import {contentGrams,normalizeRecallText,queryTerms} from './recall-query.js';

// A conjunction alone may join nouns within one question. Require a second intent.
export function dimensions(query:string):[string,string]|undefined{
 const q=query.replace(/[？?。]+$/,'').trim();
 const paired=/分别|各自|各有|结合.+和|以及/.test(q);
 const clauses=q.split(/[，,；;]/);
 const [first,second]=clauses;
 const dual=clauses.length===2&&(/两[个条项种类]|哪份|哪条|哪些|什么/.test(first)
  ||/^(又|再)/.test(second))&&/^(之前|后来|又|再|什么时候)|哪[个条份]|第.+什么/.test(second);
 if(!paired&&!dual)return;
 const parts=paired?q.replace(/^(结合|分别看看)/,'').replace(/[，,]?(?:分别|各自|各有).*$/,'').split(/[，,]?以及|和/):clauses;
 if(parts.length!==2)return;
 const a=parts[0].trim(),b=parts[1].split(/[，,]/)[0].trim();
 if(a.length>=4&&b.length>=4&&a!==b)return [a,b];
}

type Evidence={kind:string;topic:string;summary:string;score:number;source:{path:string}};
export function representative<T extends Evidence>(part:string,hits:T[]){
 const terms=queryTerms(part);
 const tokens=[...new Set([...contentGrams(terms),...terms.words,...terms.exact.filter(t=>/^[a-z0-9]+$/.test(t))])];
 const rows=hits.map(hit=>({hit,text:normalizeRecallText(hit.summary)}));
 // Weight rare summary terms above incidental matches in long task descriptions.
 const weights=tokens.map(t=>{
  const boundary=/^[a-z0-9]+$/.test(t)?new RegExp('(?<![a-z0-9])'+t+'(?![a-z0-9])'):null;
  const matches=(text:string)=>boundary?boundary.test(text):text.includes(t);
  const w=(/^[a-z]/.test(t)?2:1)/Math.sqrt(1+rows.filter(x=>x.text.includes(t)).length);
  return {matches,w};
 });
 const entities=terms.exact.filter(t=>/^[a-z][a-z0-9]{2,}$/.test(t));
 const ranked=rows.map(({hit,text})=>{
  const matched=weights.filter(term=>term.matches(text));
  const score=matched.reduce((n,{w})=>n+w,0);
  const personal=hit.kind==='memory'&&matched.length>=2;
  const topic=normalizeRecallText(hit.topic).split(' ');
  const entity=entities.some(t=>topic.includes(t));
  return {hit,rank:score*(personal?2:1)+(entity?1:0)};
 }).filter(x=>x.rank>0);
 return ranked.sort((a,b)=>b.rank-a.rank||b.hit.score-a.hit.score)[0]?.hit;
}

export function allocate<T extends Evidence>(base:T[],picks:T[],limit:number){
 const key=(h:T)=>JSON.stringify([h.kind,h.topic,normalizeRecallText(h.summary)]);
 const protectedPaths=new Set(picks.map(h=>h.source.path));
 const chosen=base.slice(0,limit);
 for(const hit of picks){
  if(chosen.some(h=>h.source.path===hit.source.path))continue;
  const duplicate=chosen.findIndex(h=>h.kind==='activity'&&key(h)===key(hit));
  if(duplicate>=0){chosen[duplicate]=hit;continue;}
  if(chosen.length>=limit){
   let slot=chosen.length-1;
   while(slot>=0&&protectedPaths.has(chosen[slot].source.path))slot--;
   if(slot<0)continue;
   chosen.splice(slot,1);
  }
  chosen.push(hit);
 }
 return chosen;
}
