// Real Linux groups with fake installers. Product observations precede the
// fixture's cleanup; its subreaper prevents the deliberate RED case leaking.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const execute = promisify(execFile);
const installer = new URL('../agent-host/lib/agents/package-install.js', import.meta.url).href;
const supervisor = fileURLToPath(new URL('./fixtures/agent-install-group-supervisor.py', import.meta.url));

async function fixture(withDescendant) {
  const root = mkdtempSync(join(tmpdir(), 'agent-install-group-'));
  try {
    const probe = join(root, 'probe.mjs');
    writeFileSync(probe, `
      import {readFileSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      import {runManager} from ${JSON.stringify(installer)};
      const running=pid=>{
        try {
          const stat=readFileSync('/proc/'+pid+'/stat','utf8');
          return stat.slice(stat.lastIndexOf(')')+2).split(' ')[0]!=='Z';
        } catch(error) {if(error.code==='ENOENT')return false;throw error;}
      };
      const controller=new AbortController();
      let ready,ids,settled=false;
      const started=new Promise(resolve=>{ready=resolve;});
      const forced=[];
      const kill=process.kill.bind(process);
      // Delegate every signal to the OS; record only this fixture's owned group.
      process.kill=(pid,signal)=>{
        if(ids&&pid===-ids.manager&&signal==='SIGKILL') {
          forced.push({beforeSettlement:!settled,managerAlreadyExited:!running(ids.manager)});
        }
        return kill(pid,signal);
      };
      const pending=runManager({file:'python3',args:[${JSON.stringify(supervisor)},'manager',${JSON.stringify(root)},${JSON.stringify(withDescendant ? 'descendant' : 'alone')}]},[],{
        signal:controller.signal,onLine:line=>ready(JSON.parse(line)),
      }).then(result=>{settled=true;return result;});
      ids=await started;
      controller.abort();
      const result=await pending;
      const managerRunningAtSettlement=running(ids.manager);
      if(ids.descendant) {
        const deadline=Date.now()+1500;
        while(running(ids.descendant)&&Date.now()<deadline)await delay(10);
      } else {
        // Keep the probe alive past the original grace period to expose a stale timer.
        await delay(1100);
      }
      console.log(JSON.stringify({ids,resultCode:result.code,managerRunningAtSettlement,forced,
        descendantRunningBeforeCleanup:ids.descendant?running(ids.descendant):false,
      }));
    `);
    const { stdout } = await execute('python3', [supervisor, 'supervise', process.execPath, probe, root], { timeout: 12_000 });
    return JSON.parse(stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('cancel waits for the owned group escalation after its manager closes', { skip: process.platform !== 'linux' }, async () => {
  const result = await fixture(true);
  assert.equal(result.ids.managerGroup, result.ids.manager);
  assert.equal(result.ids.descendantGroup, result.ids.managerGroup);
  assert.equal(result.managerRunningAtSettlement, false);
  assert.equal(result.resultCode, null);
  assert.deepEqual(result.forced, [{ beforeSettlement: true, managerAlreadyExited: true }], JSON.stringify(result));
  assert.equal(result.descendantRunningBeforeCleanup, false);
  assert.deepEqual(result.cleanupKilled, []);
  assert.equal(result.reaped.find(row => row.pid === result.ids.descendant)?.signal, 9);
});

test('cancel removes the escalation timer once the owned group is gone', { skip: process.platform !== 'linux' }, async () => {
  const result = await fixture(false);
  assert.equal(result.managerRunningAtSettlement, false);
  assert.equal(result.resultCode, null);
  assert.deepEqual(result.forced, []);
  assert.deepEqual(result.cleanupKilled, []);
});
