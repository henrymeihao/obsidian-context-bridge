import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {verifyDeployedArtifact} from '../scripts/verify-deployed-artifact.mjs';

test('artifact verification distinguishes real bytes and configuration without exposing values',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'recall-artifact-'));
 const paths={bundle:join(dir,'bundle.js'),download:join(dir,'download.js'),beforeConfig:join(dir,'before.json'),afterConfig:join(dir,'after.json')};
 try{
  await Promise.all([writeFile(paths.bundle,'export default {};'),writeFile(paths.download,'export default {};'),
   writeFile(paths.beforeConfig,JSON.stringify({vars:{fixture:'private'},triggers:{crons:['* * * * *']}})),
   writeFile(paths.afterConfig,JSON.stringify({triggers:{crons:['* * * * *']},vars:{fixture:'private'}}))]);
  const first=await verifyDeployedArtifact(paths);
  assert.equal(first.sourceMatches,true);assert.equal(first.configMatches,true);
  const cli=fileURLToPath(new URL('../scripts/verify-deployed-artifact.mjs',import.meta.url));
  const args=['--bundle',paths.bundle,'--download',paths.download,'--before-config',paths.beforeConfig,'--after-config',paths.afterConfig];
  const output=execFileSync(process.execPath,[cli,...args],{encoding:'utf8'});
  assert.ok(!output.includes('private'));
  await writeFile(paths.download,'export default {changed:true};');
  await writeFile(paths.afterConfig,JSON.stringify({vars:{fixture:'different'},triggers:{crons:[]}}));
  const changed=await verifyDeployedArtifact(paths);
  assert.equal(changed.sourceMatches,false);assert.equal(changed.configMatches,false);
  assert.deepEqual(changed.changedConfigKeys,['triggers','vars']);
  assert.throws(()=>execFileSync(process.execPath,[cli,...args],{stdio:'pipe'}),e=>e.status===1);
 }finally{await rm(dir,{recursive:true,force:true});}
});
