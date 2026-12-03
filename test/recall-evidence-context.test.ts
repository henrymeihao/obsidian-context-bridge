import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {recallMemory} from '../src/recall.js';

function setup(){const f=fixture();f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();return f;}
function note(f:ReturnType<typeof setup>,path:string,text:string){
 f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,text,text.toLowerCase(),text.length,null,null,'2026-01-01','fixture');
}

test('a real explanation outranks a checklist containing the question far from its excerpt',async()=>{
 const f=setup();try{
  const query='我为什么认为学习不能只是收藏教程链接？';
  note(f,'reflections/学习的体会.md','学习不能只是收藏教程链接。\n我认为真正掌握知识需要动手练习，再观察反馈，收藏本身不是学习成果。');
  note(f,'references/收藏教程链接清单.md','收藏教程链接清单。\n'+'unrelated material '.repeat(300)+'\n曾收到提问：'+query);
  const result=await recallMemory(f.env,{query,limit:1});
  assert.equal(result.matches[0]?.id,'reflections/学习的体会.md');
  assert.equal(result.matches[0]?.summary,'学习不能只是收藏教程链接。');
 }finally{f.sql.close();}
});

test('an index-root change before excerpt extraction cannot return a note under the old scope',async()=>{
 const f=setup();try{
  note(f,'notes/ceramicneedle.md','ceramicneedle evidence');
  const prepare=f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
  f.env.SEARCH_DB.prepare=sql=>{
   if(sql.includes('WITH normalized'))f.sql.prepare("UPDATE index_meta SET value='other-root' WHERE key='root'").run();
   return prepare(sql);
  };
  const result=await recallMemory(f.env,{query:'ceramicneedle'});
  assert.equal(result.matches.length,0);
  assert.equal(result.insufficient_evidence,true);
 }finally{f.sql.close();}
});

test('a stored question is not a reason, but remains available to ordinary note discovery',async()=>{
 const f=setup();try{
  const query='我为什么认为学习不能只是收藏教程链接？';
  note(f,'notes/学习疑问.md','用户问：'+query);
  const explanation=await recallMemory(f.env,{query});
  assert.equal(explanation.matches.length,0);
  assert.equal(explanation.insufficient_evidence,true);
  assert.equal((await recallMemory(f.env,{query:'学习疑问'})).matches[0]?.id,'notes/学习疑问.md');
 }finally{f.sql.close();}
});

test('a question followed by an actual reason cites the answer line, not the question fragment',async()=>{
 const f=setup();try{
  const query='为什么收藏教程不能代替学习？';
  const answer='因为只有练习与反馈才能发现自己的理解漏洞。';
  note(f,'notes/学习问答.md',query+'\n'+answer);
  const result=await recallMemory(f.env,{query});
  assert.equal(result.matches[0]?.summary,answer);
  assert.equal(result.matches[0]?.source.startLine,2);
 }finally{f.sql.close();}
});
