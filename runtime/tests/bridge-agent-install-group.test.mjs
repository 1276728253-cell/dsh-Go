// Real Linux processes, fake installers. The Python fixture reaps orphaned
// descendants so failure never leaves this test's child or zombie at PID 1.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const execute = promisify(execFile);
const moduleUrl = new URL('../bridge/dsh-go-bridge/lib/agents/package-install.js', import.meta.url).href;
const supervisor = fileURLToPath(new URL('./fixtures/agent-install-group-supervisor.py', import.meta.url));

async function fixture(withDescendant) {
  const root = mkdtempSync(join(tmpdir(), 'agent-install-group-'));
  const pidFile = join(root, 'owned.json');
  try {
    writeFileSync(join(root, 'descendant.mjs'), `
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
      process.send({ready:true});
    `);
    writeFileSync(join(root, 'manager.mjs'), `
      import {spawn} from 'node:child_process';
      import {writeFileSync} from 'node:fs';
      const ids={manager:process.pid};
      const ready=()=>console.log(JSON.stringify(ids));
      if (${withDescendant}) {
        const child=spawn(process.execPath,[${JSON.stringify(join(root, 'descendant.mjs'))}],{
          detached:false,stdio:['ignore','ignore','ignore','ipc'],
        });
        ids.descendant=child.pid;
        child.once('message',ready);
      }
      writeFileSync(${JSON.stringify(pidFile)},JSON.stringify(Object.values(ids)));
      if (!${withDescendant}) ready();
      setInterval(()=>{},1000);
    `);
    writeFileSync(join(root, 'probe.mjs'), `
      import {readFileSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      import {runManager} from ${JSON.stringify(moduleUrl)};
      const stat=pid=>{
        if (!pid) return null;
        try {
          const text=readFileSync('/proc/'+pid+'/stat','utf8');
          const fields=text.slice(text.lastIndexOf(')')+2).split(' ');
          return {state:fields[0],group:Number(fields[2])};
        } catch(error) {if(error.code==='ENOENT')return null;throw error;}
      };
      const alive=pid=>{const row=stat(pid);return row!==null&&row.state!=='Z';};
      const abort=new AbortController();
      let ready,ids,settled=false;
      const started=new Promise(resolve=>{ready=resolve;});
      const forced=[];
      const kill=process.kill.bind(process);
      // Observe the real OS signal boundary without replacing its behavior.
      process.kill=(pid,name)=>{
        if(ids&&pid===-ids.manager&&name==='SIGKILL')forced.push({beforeSettlement:!settled,managerAlreadyExited:!alive(ids.manager)});
        return kill(pid,name);
      };
      const pending=runManager({file:process.execPath,args:[${JSON.stringify(join(root, 'manager.mjs'))}]},[],{
        signal:abort.signal,onLine:line=>ready(JSON.parse(line)),
      }).then(result=>{settled=true;return result;});
      ids=await started;
      const sameGroup=${withDescendant}&&stat(ids.manager).group===stat(ids.descendant).group;
      abort.abort();
      const result=await pending;
      const managerAlive=alive(ids.manager);
      await delay(1250);
      console.log(JSON.stringify({sameGroup,managerAlive,resultCode:result.code,forced,
        descendantAliveAfterGrace:alive(ids.descendant),groupGone:stat(ids.manager)===null&&!alive(ids.descendant),
      }));
    `);
    const { stdout } = await execute('python3', [supervisor, process.execPath, join(root, 'probe.mjs'), pidFile], { timeout: 15_000 });
    return JSON.parse(stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('cancelling keeps the group escalation when its leader closes before a stubborn descendant', { skip: process.platform !== 'linux' }, async () => {
  const result = await fixture(true);
  assert.equal(result.sameGroup, true);
  assert.equal(result.managerAlive, false);
  assert.equal(result.resultCode, null);
  assert.equal(result.descendantAliveAfterGrace, false);
  assert.deepEqual(result.forced, [{ beforeSettlement: true, managerAlreadyExited: true }]);
  assert.equal(result.cleanupRemainingChildren, false);
});

test('cancelling a manager whose group disappeared leaves no delayed group signal', { skip: process.platform !== 'linux' }, async () => {
  const result = await fixture(false);
  assert.equal(result.groupGone, true);
  assert.deepEqual(result.forced, []);
  assert.equal(result.cleanupRemainingChildren, false);
});
