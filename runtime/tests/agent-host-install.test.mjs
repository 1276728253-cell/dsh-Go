// Real hub and child processes with fake npm/curl/bash; no downloads or agents.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const hubUrl = new URL('../agent-host/lib/agents/hub.js', import.meta.url).href;
const bridgeHubUrl = new URL('../bridge/dsh-go-bridge/lib/agents/hub.js', import.meta.url).href;
const diagnosticLogUrl = new URL('../agent-host/lib/diagnostic-log.js', import.meta.url).href;
const WINDOWS = process.platform === 'win32';
const fakeManager = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const root = process.env.FIXTURE_ROOT;
const name = process.env.MANAGER_NAME || 'npm';
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify({name,args}) + '\\n');
if (args[0] === 'config') {
  console.log(args.at(-1) === 'registry' ? 'https://registry.npmjs.org/' : 'undefined');
  return;
}
if (args[0] === 'root') { console.log(path.join(root, 'global', 'node_modules')); return; }
const packages = args.filter(arg => ['@openai/codex@', '@earendil-works/pi-coding-agent@', 'pi-acp@'].some(prefix => arg.startsWith(prefix)));
const id = packages.some(p => p.startsWith('@openai/')) ? 'codex' : 'pi';
if (process.env.STUBBORN) {
  process.on('SIGTERM', () => {});
  fs.writeFileSync(path.join(root, id + '.pid'), String(process.pid));
  console.log('ready:' + id);
  setInterval(() => {}, 1000);
  return;
}
console.log('package:' + id);
if (process.env.EXTRA_OUTPUT) console.log(process.env.EXTRA_OUTPUT);
for (const spec of packages) {
  const split = spec.lastIndexOf('@');
  const pkg = spec.slice(0, split), version = spec.slice(split + 1);
  if (process.env.SKIP_PACKAGE === pkg) continue;
  const dir = path.join(root, 'global', 'node_modules', pkg);
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name:pkg,version}));
  const command = pkg === '@openai/codex' ? 'codex' : pkg === 'pi-acp' ? 'pi-acp' : 'pi';
  if (process.env.SKIP_COMMAND === command) continue;
  fs.writeFileSync(path.join(root, 'bin', command + (process.platform === 'win32' ? '.cmd' : '')), '', {mode:0o755});
}
`;

async function fixture(body, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-install-'));
  try {
    const bin = join(root, 'bin');
    const nodeBin = join(root, 'node', 'bin');
    const cli = join(root, 'node', 'lib', 'node_modules', 'npm', 'bin');
    mkdirSync(bin, { recursive: true });
    mkdirSync(nodeBin, { recursive: true });
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(root, 'calls'), '');
    const node = join(nodeBin, WINDOWS ? 'node.exe' : 'node');
    symlinkSync(process.execPath, node);
    writeFileSync(join(cli, 'npm-cli.js'), fakeManager);
    if (!WINDOWS) {
      for (const name of ['curl', 'bash']) {
        const source = `#!${process.execPath}\nconst fs=require('node:fs');const path=require('node:path');const args=process.argv.slice(2);const root=process.env.FIXTURE_ROOT;
          fs.appendFileSync(path.join(root,'calls'),JSON.stringify({name:${JSON.stringify(name)},args})+'\\n');
          if (${JSON.stringify(name)}==='curl') {
            if(process.env.FAIL_DOWNLOAD) process.exit(22);
            fs.writeFileSync(args[args.indexOf('-o')+1],'#!/bin/bash\\n');
          } else if(process.env.SKIP_COMMAND!=='agy') {fs.writeFileSync(path.join(root,'bin','agy'),'',{mode:0o755});}
        `;
        writeFileSync(join(bin, name), source, { mode: 0o755 });
      }
    }
    const script = `
      process.execPath = ${JSON.stringify(node)};
      const fs = await import('node:fs');
      const {join} = await import('node:path');
      const {AgentHub} = await import(${JSON.stringify(options.bridge ? bridgeHubUrl : hubUrl)});
      const {createDiagnosticLog} = await import(${JSON.stringify(diagnosticLogUrl)});
      const root = ${JSON.stringify(root)}, bin = ${JSON.stringify(bin)};
      const command = name => join(bin, name + (process.platform === 'win32' ? '.cmd' : ''));
      let releaseOld, enteredOld;
      const oldEntered = new Promise(resolve => { enteredOld = resolve; });
      let firstCodex = true;
      const backend = id => ({
        id, descriptor:{label:id},
        async detect() {
          if (id === 'codex' && process.env.OLD_DETECT && firstCodex) {
            firstCodex = false;
            return new Promise(resolve => { releaseOld = resolve; enteredOld(); });
          }
          const name = id.startsWith('acp:') ? id === 'acp:pi' ? 'pi-acp' : 'agy' : id;
          return {installed:fs.existsSync(command(name)), ...(id === 'codex' ? {version:'0.177.4'} : {})};
        },
        async open() {throw new Error('installation must not open a session');},
      });
      const diagnostics = [];
      const dataRoot = join(root,'data');
      const diagnosticLog = createDiagnosticLog(dataRoot,{debug:line=>diagnostics.push(line),warn:line=>diagnostics.push(line)});
      const hub = new AgentHub({dataRoot,logger:diagnosticLog,load:async()=>({
        CLAUDE_SDK_VERSION:'0.3.346',claudeBackend:backend('claude'),codexBackend:backend('codex'),
        ACP_PRESETS:[{key:'pi',label:'Pi'},{key:'agy',label:'Antigravity'}],createAcpBackend:spec=>backend('acp:'+spec.key),
        useClaudeSdkModule(){},
      })});
      try {${body}} finally {await hub.dispose();await diagnosticLog.close();}
    `;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], {
      timeout: 20_000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')),
        PATH: bin, FIXTURE_ROOT: root,
        SKIP_PACKAGE: options.skipPackage ?? '', SKIP_COMMAND: options.skipCommand ?? '',
        STUBBORN: options.stubborn ? '1' : '', FAIL_DOWNLOAD: options.failDownload ? '1' : '', OLD_DETECT: options.oldDetect ? '1' : '',
        EXTRA_OUTPUT: options.output ?? '',
      },
    });
    const calls = readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { ...JSON.parse(stdout.trim()), calls };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('missing Codex and Pi advertise their fixed installation versions', async () => {
  const { rows } = await fixture('console.log(JSON.stringify({rows:await hub.list()}));');
  assert.equal(rows.find(row => row.id === 'codex').install.version, '0.177.4');
  assert.equal(rows.find(row => row.id === 'acp:pi').install.version, '1.10.0');
});

test('per-backend installs coalesce requests and isolate progress while refreshing detection', async () => {
  const result = await fixture(`
    const before = await hub.list();
    const a=[],b=[],p=[];
    const results = await Promise.all([
      hub.install('codex',e=>a.push(e)),hub.install('codex',e=>b.push(e)),hub.install('acp:pi',e=>p.push(e)),
    ]);
    console.log(JSON.stringify({before,results,a,b,p,after:await hub.list()}));
  `);
  assert.ok(result.results.every(value => value.ok), JSON.stringify(result.results));
  const installs = result.calls.filter(call => call.args[0] === 'install');
  assert.equal(installs.length, 2);
  assert.ok(installs.every(call => call.args.includes('--global')));
  assert.ok(installs.some(call => call.args.includes('@openai/codex@0.177.4')));
  assert.ok(installs.some(call => call.args.includes('@earendil-works/pi-coding-agent@1.10.0') && call.args.includes('pi-acp@0.0.36')));
  assert.ok(installs.every(call => !call.args.includes('--omit=optional')));
  assert.ok(result.a.some(e => e.text === 'package:codex'));
  assert.ok(result.b.some(e => e.text === 'package:codex'));
  assert.ok(result.p.some(e => e.text === 'package:pi'));
  assert.ok(result.a.every(e => e.text !== 'package:pi'));
  assert.ok(result.p.every(e => e.text !== 'package:codex'));
  assert.ok([result.a, result.b, result.p].every(events => events.at(-1).stage === 'complete'));
  assert.ok(result.after.filter(row => ['codex', 'acp:pi'].includes(row.id)).every(row => row.installed && row.install === undefined));
});

for (const bridge of [false, true]) test(`${bridge ? 'bridge' : 'host'} coalesced installation output reaches the diagnostic logger once without credentials`, async () => {
  const output = 'install detail: Bearer synthetic-install-token; npm_synthetic_key; https://example.invalid/private?token=synthetic-url-token';
  const result = await fixture(`
    const first=[],second=[];
    const results=await Promise.all([
      hub.install('codex',event=>first.push(event)),hub.install('codex',event=>second.push(event)),
    ]);
    await diagnosticLog.close();
    const disk=fs.readFileSync(join(dataRoot,'logs','agent-host.log'),'utf8');
    console.log(JSON.stringify({results,first,second,diagnostics,disk}));
  `, { output, bridge });
  assert.ok(result.results.every(value => value.ok));
  const lines = result.diagnostics.filter(line => line.includes('install detail:'));
  assert.equal(lines.length, 1, 'one install job emits each output line once, regardless of observers');
  assert.equal(result.disk.match(/install detail:/g)?.length, 1);
  for (const line of [...lines, result.disk, ...result.first.map(event => event.text ?? ''), ...result.second.map(event => event.text ?? '')]) {
    for (const secret of ['synthetic-install-token', 'npm_synthetic_key', 'synthetic-url-token', '/private']) {
      assert.equal(line.includes(secret), false);
    }
  }
  assert.match(lines[0], /https:\/\/example\.invalid/);
});

test('disposing settles every backend install after its child exits', async () => {
  const { outcomes, alive } = await fixture(`
    let ready, count=0;
    const started=new Promise(resolve=>{ready=resolve;});
    const progress=e=>{if(e.text?.startsWith('ready:')&&++count===2)ready();};
    const jobs=[hub.install('codex',progress),hub.install('acp:pi',progress)];
    await started;
    await hub.dispose();
    const outcomes=await Promise.all(jobs);
    const alive=['codex','pi'].map(id=>{
      const pid=Number(fs.readFileSync(join(root,id+'.pid'),'utf8'));
      try {process.kill(pid,0);return true;} catch(error) {if(error.code==='ESRCH')return false;throw error;}
    });
    console.log(JSON.stringify({outcomes,alive}));
  `, { stubborn: true });
  assert.deepEqual(alive, [false, false]);
  assert.ok(outcomes.every(result => result.ok === false));
});

for (const bridge of [false, true]) {
  test(`${bridge ? 'bridge' : 'host'}: cancellation during final detection cannot report installation success`, async () => {
    const { result, stages } = await fixture(`
      const stages=[];
      const installing=hub.install('codex',event=>stages.push(event.stage));
      await oldEntered;
      const disposed=hub.dispose();
      releaseOld({installed:true});
      const result=await installing;
      await disposed;
      console.log(JSON.stringify({result,stages}));
    `, { oldDetect: true, bridge });
    assert.deepEqual({ok:result.ok,stage:stages.at(-1)}, {ok:false,stage:'failed'});
    assert.match(result.tail.join('\n'), /cancelled/);
  });
}

for (const bridge of [false, true]) {
  test(`${bridge ? 'bridge' : 'host'} agy download failure never runs its script or switches download sources`, { skip: process.platform !== 'linux' }, async () => {
    const { result, stages, directoryExists, calls } = await fixture(`
      const stages=[];
      const result=await hub.install('acp:agy',event=>stages.push(event.stage));
      const calls=fs.readFileSync(join(root,'calls'),'utf8').trim().split('\\n').map(JSON.parse);
      const args=calls.find(call=>call.name==='curl').args;
      console.log(JSON.stringify({result,stages,directoryExists:fs.existsSync(join(args[args.indexOf('-o')+1],'..'))}));
    `, { failDownload: true, bridge });
    assert.equal(result.ok, false);
    assert.equal(stages.at(-1), 'failed');
    assert.equal(directoryExists, false);
    assert.deepEqual(calls.map(call => call.name), ['curl']);
  });

  test(`${bridge ? 'bridge' : 'host'} agy runs the official downloaded file with the fixed install directory and removes it`, { skip: process.platform !== 'linux' }, async () => {
    const { result, stages, directoryExists, calls } = await fixture(`
      const stages=[];
      const result=await hub.install('acp:agy',event=>stages.push(event.stage));
      const calls=fs.readFileSync(join(root,'calls'),'utf8').trim().split('\\n').map(JSON.parse);
      const args=calls.find(call=>call.name==='curl').args;
      console.log(JSON.stringify({result,stages,directoryExists:fs.existsSync(join(args[args.indexOf('-o')+1],'..'))}));
    `, { bridge });
    assert.equal(result.ok, true);
    assert.equal(stages.at(-1), 'complete');
    assert.equal(directoryExists, false);
    assert.deepEqual(calls.map(call => call.name), ['curl', 'bash']);
    const curl = calls.find(call => call.name === 'curl');
    const bash = calls.find(call => call.name === 'bash');
    assert.ok(curl.args.includes('https://antigravity.google/cli/install.sh'));
    assert.equal(bash.args[0], curl.args[curl.args.indexOf('-o') + 1]);
    assert.deepEqual(bash.args.slice(-2), ['-d', '/usr/local/bin']);
  });

  test(`${bridge ? 'bridge' : 'host'} agy script success still fails when detection cannot find the command`, { skip: process.platform !== 'linux' }, async () => {
    const { result, stages, calls } = await fixture(`
      const stages=[];
      const result=await hub.install('acp:agy',event=>stages.push(event.stage));
      console.log(JSON.stringify({result,stages}));
    `, { skipCommand: 'agy', bridge });
    assert.equal(result.ok, false);
    assert.equal(stages.at(-1), 'failed');
    assert.match(result.tail.join('\n'), /not found/i);
    assert.deepEqual(calls.map(call => call.name), ['curl', 'bash']);
  });
}
