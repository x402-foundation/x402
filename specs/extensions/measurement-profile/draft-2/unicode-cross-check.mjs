import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,createPrivateKey,sign} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {evaluate,jcs} from '../check-fixtures.mjs';
const root=fileURLToPath(new URL('.',import.meta.url));
const read=f=>JSON.parse(readFileSync(root+f,'utf8'));
const sha=b=>createHash('sha256').update(b).digest('hex');
const original=read('fixtures/pass-http-partial.json'), keys=read('../fixtures/key-set.json');
const testKey=kid=>createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),createHash('sha256').update('x402 measurement profile test key '+kid).digest()]),format:'der',type:'pkcs8'});
const clone=x=>JSON.parse(JSON.stringify(x));
const resign=f=>{delete f.record.signature;f.record.signature='ed25519:'+sign(null,Buffer.from(jcs(f.record),'utf8'),testKey(f.record.kid)).toString('base64');f.pointer.sha256=sha(jcs(f.record))};
const cases=[];
function add(name,change,expected,repin=false){
 const fixture=clone(original),keySet=clone(keys);change(fixture,keySet);if(repin)resign(fixture);
 cases.push({name,fixture,keySet,expected});
}
add('unchanged-record',()=>{},null);
add('lone-high',f=>{f.record.definition.population.uri+='\ud800'},'invalid_unicode');
add('lone-low',f=>{f.record.definition.population.uri+='\udc00'},'invalid_unicode');
add('misordered-pair',f=>{f.record.definition.population.uri+='\udc00\ud800'},'invalid_unicode');
add('dangling-after-pair',f=>{f.record.definition.population.uri+='\ud83d\ude00\ud800'},'invalid_unicode');
add('bmp-noncharacter',f=>{f.record.definition.population.uri+='\ufdd0'},'invalid_unicode');
add('supplementary-noncharacter',f=>{f.record.definition.population.uri+=String.fromCodePoint(0x1ffff)},'invalid_unicode');
add('key-name',f=>{f.record.definition['bad\ud800']='x'},'invalid_unicode');
add('pointer-string',f=>{f.pointer.extra='\ud800'},'invalid_unicode');
add('key-set-string',(f,k)=>{k.keys[0].kid+='\ud800'},'invalid_unicode');
add('valid-supplementary',f=>{f.record.definition.population.uri+='\ud83d\ude00'},null,true);
add('valid-bmp',f=>{f.record.definition.population.uri+='café'},null,true);
add('valid-decomposed',f=>{f.record.definition.population.uri+='cafe\u0301'},null,true);
add('unsafe-count',f=>{f.record.definition.population.size=9007199254740992},'malformed');
add('huge-count',f=>{f.record.definition.population.size=1e100},'malformed');
add('safe-count-boundary',f=>{f.record.definition.population.size=9007199254740991},null,true);
const external=process.argv[2];
if(external){
 const expectedFiles={
 'surrogate-uri-node-valid.json':'6836405b441531e55655f9f5e2d1d5541a141f2d2f1b2e034a2bd765377804f6',
 'surrogate-uri-python-digest.json':'c5765fa8e6d0035a375d2956e6f11e411a375290fa72dd5905b4a42362bcc8b5'};
 for(const [name,digest] of Object.entries(expectedFiles)){
  const b=readFileSync(external+'/'+name);assert.equal(sha(b),digest);
  cases.push({name:'reviewer:'+name,fixture:JSON.parse(b),keySet:keys,expected:'invalid_unicode'});
 }
}
const results=cases.map(c=>{let actual=evaluate(c.fixture.pointer,c.fixture.record,c.keySet);assert.equal(actual,c.expected,c.name);return {name:c.name,result:actual??'valid'}});
const direct=[
 {name:'direct-lone-string',value:'\ud800',invalid:true},
 {name:'direct-nested-value',value:{x:['\udfff']},invalid:true},
 {name:'direct-key',value:{['\ud800']:1},invalid:true},
 {name:'direct-noncharacter',value:String.fromCodePoint(0x10ffff),invalid:true},
 {name:'direct-valid-pair',value:{x:'\ud83d\ude00'},invalid:false},
 {name:'direct-nfc',value:'café',invalid:false},
 {name:'direct-nfd',value:'cafe\u0301',invalid:false},
];
const serialized=direct.map(x=>{if(x.invalid){assert.throws(()=>jcs(x.value),/invalid_unicode/);return {name:x.name,result:'invalid_unicode'}}return {name:x.name,result:sha(jcs(x.value))}});
assert.notEqual(serialized[5].result,serialized[6].result);
const py=JSON.parse(execFileSync('python3',[root+'unicode-check.py'],{input:JSON.stringify({cases,direct}),encoding:'utf8'}));
assert.deepEqual(py,{results,serialized});
console.log(JSON.stringify({record_cases:results.length,canonicalization_cases:serialized.length,external_cases:external?2:0,agreement:true,results,serialized,scope:'same-operator implementations; reviewer inputs independently authored; test keys only; no live payment'},null,2));
