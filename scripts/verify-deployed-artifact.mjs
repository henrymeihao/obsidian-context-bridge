import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export async function verifyDeployedArtifact({bundle,download,beforeConfig,afterConfig}){
 const [expected,actual,before,after]=await Promise.all([
  readFile(bundle),readFile(download),readFile(beforeConfig,'utf8'),readFile(afterConfig,'utf8'),
 ]);
 const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
 const a=JSON.parse(before),b=JSON.parse(after);
 if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)||Array.isArray(b))throw Error('Artifact configurations must be JSON objects');
 const changedConfigKeys=[...new Set([...Object.keys(a),...Object.keys(b)])]
  .filter(key=>!isDeepStrictEqual(a[key],b[key])).sort();
 return {sourceMatches:expected.equals(actual),expectedSha256:hash(expected),actualSha256:hash(actual),
  configMatches:isDeepStrictEqual(a,b),changedConfigKeys};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const names=new Map([['--bundle','bundle'],['--download','download'],['--before-config','beforeConfig'],['--after-config','afterConfig']]);
 const args=process.argv.slice(2),options={};
 for(let i=0;i<args.length;i+=2){
  const key=names.get(args[i]),value=args[i+1];
  if(!key||!value||value.startsWith('--')||key in options)throw Error('Supply each artifact flag exactly once');
  options[key]=value;
 }
 if(Object.keys(options).length!==names.size)throw Error('Required: --bundle --download --before-config --after-config');
 const result=await verifyDeployedArtifact(options);
 console.log(JSON.stringify(result));
 if(!result.sourceMatches||!result.configMatches)process.exitCode=1;
}
