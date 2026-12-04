import {readFile,writeFile,realpath} from 'node:fs/promises';
import {resolve,relative} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';

export async function loadLocalEmbedding(runtime,model){
 const modelPath=await realpath(resolve(model));
 const name=modelPath.split('/').at(-1);
 const models={
  'multilingual-e5-small':{sha:'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',passagePrefix:'passage: ',queryPrefix:'query: '},
  'paraphrase-multilingual-MiniLM-L12-v2':{sha:'66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc',passagePrefix:'',queryPrefix:''},
 };
 const metadata=models[name];if(!metadata)throw Error('Unknown unpinned local model');
 const weights=await readFile(resolve(modelPath,'onnx/model_quantized.onnx'));
 const sha=createHash('sha256').update(weights).digest('hex');
 if(sha!==metadata.sha)throw Error('Model weights differ from the pinned artifact');
 for(const file of ['tokenizer.json','config.json','tokenizer_config.json'])JSON.parse(await readFile(resolve(modelPath,file),'utf8'));
 const {pipeline,env}=await import(pathToFileURL(resolve(runtime,'src/transformers.js')).href);
 env.allowRemoteModels=false;
 const previous=globalThis.fetch;globalThis.fetch=async()=>{throw Error('Network forbidden during embedding inference');};
 let extractor;
 try{extractor=await pipeline('feature-extraction',modelPath,{dtype:'q8',device:'cpu',local_files_only:true});}
 catch(error){globalThis.fetch=previous;throw error;}
 return {
  sha,
  passagePrefix:metadata.passagePrefix,
  queryPrefix:metadata.queryPrefix,
  async embed(texts){
   for(const text of texts){
    const encoded=await extractor.tokenizer(text,{truncation:false,padding:false});
    if(encoded.input_ids.data.length>512)throw Error('Embedding input exceeds model capacity; do not silently truncate');
   }
   return (await extractor(texts,{pooling:'mean',normalize:true})).tolist();
  },
  async close(){await extractor.dispose();globalThis.fetch=previous;},
 };
}

export const semanticFixtures=[
 {id:'reflection',text:'阶段复盘：最近半年，我离开原来的岗位，开始实习和找工作。也开始运动和独自旅行。我意识到不能只顾事业，要兼顾生活体验，接下来学习外语并扩大视野。'},
 {id:'interview-guide',text:'面试题库：职业发展、职业目标、人生目标、生活规划。回答时先描述职业规划，再说明个人优势、预期薪资和求职原因。'},
 {id:'cooking',text:'番茄炒蛋做法：鸡蛋炒熟后盛出，加入番茄翻炒，最后加盐调味。'},
 {id:'work-location',text:'当时决定在家办公，是为了照顾家人，也因为每天往返办公室耗费三个小时。后来家人康复，我重新开始到办公室协作。'},
 {id:'travel-checklist',text:'出行前准备：订酒店、买车票、查天气、列出景点清单。'},
 {id:'human-review',text:'项目判断：代码审查工具能够发现问题，但可能漏掉跨文件的业务约束。发布前仍需要工程师复核，不能把工具通过当作没有缺陷。'},
];
export const semanticQuestions=[
 {id:'reflection-zh',query:'我在工作选择与日常生活之间的重心是怎样变化的？',expected:'reflection'},
 {id:'reflection-en',query:'How have my career and life priorities changed over the past months?',expected:'reflection'},
 {id:'location-zh',query:'当初为什么不去办公室上班，后来又为什么回去了？',expected:'work-location'},
 {id:'location-en',query:'Why did I work from home and later return to the office?',expected:'work-location'},
 {id:'review-zh',query:'自动检查都通过了，是否可以省掉人的把关？',expected:'human-review'},
 {id:'review-en',query:'Can we skip human review after automated checks pass?',expected:'human-review'},
];

async function main(){
 const args=process.argv.slice(2),get=key=>args[args.indexOf(key)+1];
 if(!['--runtime','--model','--out'].every(key=>args.includes(key)))throw Error('Required: --runtime --model --out');
 const root=await realpath(resolve('work')),out=resolve(get('--out')),rel=relative(root,out);
 if(!rel||rel.startsWith('..')||rel.startsWith('/'))throw Error('Output must stay in private work');
 const model=await loadLocalEmbedding(get('--runtime'),get('--model'));
 try{
  const vectors=await model.embed(semanticFixtures.map(row=>model.passagePrefix+row.text));
  const queries=await model.embed(semanticQuestions.map(row=>model.queryPrefix+row.query));
  const rows=semanticQuestions.map((question,index)=>{
   const ranking=semanticFixtures.map((document,i)=>({id:document.id,score:vectors[i].reduce((sum,n,j)=>sum+n*queries[index][j],0)})).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
   return {id:question.id,expected:question.expected,ranking,passed:ranking[0].id===question.expected};
  });
  const result={protocol:'synthetic-semantic-probe-v1',model:get('--model').split('/').at(-1),sha256:model.sha,networkDuringInference:false,cases:rows.length,passed:rows.filter(row=>row.passed).length,rows};
  await writeFile(out,JSON.stringify(result,null,2),{flag:'wx',mode:0o600});
  console.log(JSON.stringify(result));if(result.passed!==result.cases)process.exitCode=1;
 }finally{await model.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
