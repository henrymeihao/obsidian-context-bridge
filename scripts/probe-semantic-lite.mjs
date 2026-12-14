// Synthetic, bounded REST probe. No vault, D1, model-generated input, or private fixtures.
import {z} from 'zod';
import {performance} from 'node:perf_hooks';

const model='@cf/baai/bge-reranker-base';
const examples=[
 ['陶瓷杯为什么裂开？','降温太快导致杯体开裂。','咖啡杯是蓝色的。'],
 ['图书馆哪里能归还借来的书？','还书箱在一楼入口。','二楼书架上有小说。'],
 ['How do seeds sprout?','Water and warmth trigger germination.','The seed packet is rectangular.'],
 ['为什么观星活动临时取消了？','云层太厚，无法看到星星。','望远镜收在柜子里。'],
 ['Where is the red planet?','Mars orbits the Sun between Earth and Jupiter.','The red kite flew away.']
];
const samples=Array.from({length:20},(_,i)=>{
 const [query,answer,other]=examples[i%examples.length];
 const size=[2,5,10,20][Math.floor(i/examples.length)],expected=i%size;
 const contexts=Array.from({length:size},(_,j)=>({text:j===expected?answer:j===0||j===1?other:'样本 '+j+'：展厅中陈列着不同年代的石器。'}));
 return {input:{query,contexts,top_k:1},expected};
});
const response=z.object({success:z.literal(true),result:z.object({response:z.array(z.object({id:z.number().int().nonnegative(),score:z.number().finite()})).length(1)})});
async function probe(){
 if(process.argv.length===2){console.log({dryRun:true,model,requests:samples.length,candidates:samples.reduce((s,x)=>s+x.input.contexts.length,0)});return}
 if(process.argv.length!==3||process.argv[2]!=='--cloud-synthetic')throw Error('Unsupported mode');
 const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
 if(!account||!/^[a-f0-9]{32}$/i.test(account)||!token)throw Error('Missing approved Cloudflare API environment');
 const url='https://api.cloudflare.com/client/v4/accounts/'+account+'/ai/run/'+model;
 const results=[];
 for(const {input,expected} of samples){
  const started=performance.now();
  const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
   headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(input)});
  if(!res.ok)throw Error('HTTP '+res.status);
  const parsed=response.safeParse(await res.json());if(!parsed.success)throw Error('Unexpected model output');
  const {id,score}=parsed.data.result.response[0];
  if(id>=input.contexts.length||score<0||score>1)throw Error('Incompatible index or score range');
  results.push({size:input.contexts.length,correct:expected===id,accepted:score>=0.5,score,ms:Math.round(performance.now()-started)});
 }
 const times=results.map(r=>r.ms).sort((a,b)=>a-b);
 console.log(JSON.stringify({model,results,p95:times[Math.ceil(.95*times.length)-1],correct:results.filter(r=>r.correct).length,total:results.length}));
 if(results.some(r=>!r.correct))process.exitCode=1;
}
probe().catch(e=>{console.error(/^(HTTP \d+|Missing approved Cloudflare API environment|Unsupported mode|Unexpected model output|Incompatible index or score range)$/.test(e.message)?e.message:'Probe failed or timed out');process.exitCode=1});
