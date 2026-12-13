import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,lstat,readFile,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {VirtualSubprocessRuntime} from '../../ohos/process/runtime.mjs';
import {assertCommand} from './process-command-test-utils.mjs';
let root,work,runtime;
const input='甲🙂e\u0301\t乙\n'; // 15 UTF-8 bytes, 7 code points, 1 newline, 2 words.
before(async()=>{root=await mkdtemp(join(tmpdir(),'ohos-wc-'));work=join(root,'work');const temp=join(root,'temp');await mkdir(work);await mkdir(temp);await writeFile(join(work,'input.txt'),input);await writeFile(join(work,'second.txt'),'x\n');await writeFile(join(work,'empty.txt'),'');runtime=new VirtualSubprocessRuntime({workspaceRoots:[work],temporaryRoot:temp});});
after(async t=>{
 const errors=[];
 try{await runtime?.dispose();}catch(error){errors.push(error);}
 try{if(root)await rm(root,{recursive:true,force:true});}catch(error){errors.push(error);}
 for(const error of errors)t.diagnostic(String(error?.stack??error));
 if(errors.length)throw errors[0];
 if(runtime){assert.equal(runtime.live.size,0);assert.equal(runtime.prepared.size,0);}
});
async function run(command){
 const h=runtime.spawn({argv:['bash','-c',command],cwd:work,env:{LC_ALL:'C.UTF-8',LANG:'C.UTF-8'},graceMs:100,stdio:{stdin:'ignore',stdout:{maxBytes:65536},stderr:{maxBytes:65536}}});
 const result=await h.done;assert.equal(result.exitCode,0);assert.equal(result.signal,null);assert.equal(h.collected.stderr.readFrom(0).text,'');assert(await h.waitForExit());return h.collected.stdout.readFrom(0).text;
}
const lines=text=>text.trim().split('\n').map(line=>line.trim().split(/\s+/u));
test('wc combines separate character and byte columns on stdin in fixed order',async()=>{
 for(const flags of ['-cm','-mc','--chars --bytes','-c -m -c'])assert.deepEqual(lines(await run(`wc ${flags} < input.txt`)),[['7','15']],flags);
});
test('wc combined line and word options retain both Unicode counts',async()=>{
 assert.deepEqual(lines(await run('wc -lcm < input.txt')),[['1','7','15']]);assert.deepEqual(lines(await run('wc -mclw < input.txt')),[['1','2','7','15']]);
});
test('wc default and single-selection behavior retain bytes and Unicode code points',async()=>{
 for(const [flags,expected] of [['',['1','2','15']],['-c',['15']],['-m',['7']],['-l',['1']],['-w',['2']],['-lc',['1','15']],['-lm',['1','7']]])assert.deepEqual(lines(await run(`wc ${flags} < input.txt`)),[expected],flags);
});
test('wc files and total keep independent byte and character sums and aligned columns',async()=>{
 const text=await run('wc -cm input.txt second.txt');assert.deepEqual(lines(text),[['7','15','input.txt'],['2','2','second.txt'],['9','17','total']]);
 const rows=text.trimEnd().split('\n');assert.equal(rows[0].indexOf('input.txt'),rows[1].indexOf('second.txt'));assert.equal(rows[0].indexOf('input.txt'),rows[2].indexOf('total'));
 assert.deepEqual(lines(await run('wc -mclw input.txt second.txt')),[['1','2','7','15','input.txt'],['1','1','2','2','second.txt'],['2','3','9','17','total']]);
});
test('wc byte/character counts survive a real virtual pipeline',async()=>{assert.deepEqual(lines(await run('cat input.txt | wc -mc')),[['7','15']]);});
test('wc empty input retains both zero columns',async()=>{assert.deepEqual(lines(await run('wc -cm < empty.txt')),[['0','0']]);});

async function snapshotFiles(directory, inputs) {
 return Promise.all(inputs.map(async ({name})=>{
  const path=join(directory,name),info=await lstat(path,{bigint:true});
  const {mode,size,dev,ino,nlink,uid,gid,mtimeNs,ctimeNs}=info;
  return {name,regular:info.isFile(),mode,size,dev,ino,nlink,uid,gid,mtimeNs,ctimeNs,content:await readFile(path)};
 }));
}

const countCases = [
  {
    "inputs": [
      {
        "name": "bom.txt",
        "hex": "efbbbf41"
      },
      {
        "name": "plain.txt",
        "hex": "41"
      }
    ],
    "cases": [
      {
        "title": "wc -m includes a leading UTF-8 BOM",
        "command": "wc -m bom.txt",
        "stdout": "2 bom.txt\n"
      },
      {
        "title": "wc -m preserves a file without a BOM",
        "command": "wc -m plain.txt",
        "stdout": "1 plain.txt\n"
      },
      {
        "title": "wc -c counts the bytes of a leading UTF-8 BOM",
        "command": "wc -c bom.txt",
        "stdout": "4 bom.txt\n"
      },
      {
        "title": "wc -l does not treat a leading UTF-8 BOM as a newline",
        "command": "wc -l bom.txt",
        "stdout": "0 bom.txt\n"
      }
    ]
  },
  {
    "inputs": [
      {
        "name": "ascii.txt",
        "hex": "610b620c63"
      },
      {
        "name": "plain.txt",
        "hex": "612062"
      }
    ],
    "cases": [
      {
        "title": "wc -w splits words at ASCII vertical tab and form feed",
        "command": "wc -w ascii.txt",
        "stdout": "3 ascii.txt\n"
      },
      {
        "title": "wc -w preserves ordinary space separation",
        "command": "wc -w plain.txt",
        "stdout": "2 plain.txt\n"
      },
      {
        "title": "wc -c counts ASCII vertical tab and form feed as bytes",
        "command": "wc -c ascii.txt",
        "stdout": "5 ascii.txt\n"
      },
      {
        "title": "wc -l does not count vertical tab and form feed as LF",
        "command": "wc -l ascii.txt",
        "stdout": "0 ascii.txt\n"
      }
    ]
  }
];

for(const group of countCases)for(const query of group.cases)test(query.title,async t=>{
 const owned=await mkdtemp(join(work,'wc-counts-'));
 t.after(async()=>{
  await rm(owned,{recursive:true,force:true});
  await assert.rejects(lstat(owned),{code:'ENOENT'});
  assert.equal(runtime.live.size,0);assert.equal(runtime.prepared.size,0);
 });
 for(const input of group.inputs){
  const path=join(owned,input.name);
  await writeFile(path,Buffer.from(input.hex,'hex'));await chmod(path,0o644);
 }
 const initial=await snapshotFiles(owned,group.inputs);
 for(const [i,file]of initial.entries()){
  assert.equal(file.regular,true);assert.equal(file.mode&0o7777n,0o644n);
  assert.deepEqual(file.content,Buffer.from(group.inputs[i].hex,'hex'));
 }
 assert.equal(runtime.live.size,0);assert.equal(runtime.prepared.size,0);
 await assertCommand(runtime,['bash','-c',query.command],{stdout:Buffer.from(query.stdout)},
  {cwd:owned,env:{LC_ALL:'C.UTF-8',LANG:'C.UTF-8'},graceMs:100});
 assert.deepEqual(await snapshotFiles(owned,group.inputs),initial,query.command);
 assert.equal(runtime.live.size,0);assert.equal(runtime.prepared.size,0);
});
