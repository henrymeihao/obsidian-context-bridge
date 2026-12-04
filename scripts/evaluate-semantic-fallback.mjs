import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const args=process.argv.slice(2),get=key=>{const index=args.indexOf(key);if(index<0||!args[index+1])throw Error(`Missing ${key}`);return args[index+1];};
if(!['--reference','--out'].every(key=>args.includes(key)))throw Error('Required: --reference --out');
const report=JSON.parse(await readFile(resolve(get('--reference')),'utf8'));
const coverage=(row,paths)=>row.expected?0:0;
// The reference report already contains the exhaustive required source groups only through
// the baseline and method metrics. Re-read the paired frozen case file by preserving the
// exact paths in the reference report and use the original evaluation rows for expectations.
const cases=JSON.parse(await readFile(resolve(report.identity.casesPath||get('--cases')||'work/private-cases.json'),'utf8'));
const rows=report.results.map(row=>({id:row.id,...row}));
const expected=new Map(cases.map(c=>[c.id,c.expected]));
const score=(row,paths)=>{
 const groups=expected.get(row.id);if(!groups)throw Error(`Missing case ${row.id}`);
 const distinct=[...new Set(paths)].slice(0,5);
 return groups.filter(group=>group.some(path=>distinct.includes(path))).length/groups.length;
};
const methods={baseline:[],replace1:[],replace2:[],replace3:[]};
for(const row of rows){
 const base=row.baselinePaths.slice(0,5);
 methods.baseline.push(score(row,base));
 for(const n of [1,2,3]){
  const sem=row.semanticTop20.filter(path=>!base.includes(path)).slice(0,n);
  const candidate=[...base.slice(0,5-n),...sem];
  methods[`replace${n}`].push(score(row,candidate));
 }
}
const summary=Object.fromEntries(Object.entries(methods).map(([name,values])=>[name,{coverage:values.reduce((a,b)=>a+b,0)/values.length,improved:rows.filter((r,i)=>values[i]>methods.baseline[i]).map(r=>r.id),regressed:rows.filter((r,i)=>values[i]<methods.baseline[i]).map(r=>r.id)}]));
await writeFile(resolve(get('--out')),JSON.stringify({protocol:'semantic-fallback-sweep-v1',reference:get('--reference'),summary},null,2),{flag:'wx',mode:0o600});
console.log(JSON.stringify({summary}));
