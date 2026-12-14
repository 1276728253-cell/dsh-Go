import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const inputs = {
  'input.txt': Buffer.from('-x\nplain\n'),
  '-x': Buffer.from('marker\n'),
};
const jsonMatch = '{"type":"match","data":{"path":{"text":"input.txt"},"lines":{"text":"-x\\n"},"line_number":1,"absolute_offset":0,"submatches":[{"match":{"text":"-x"},"start":0,"end":2}]}}\n';
const cases = [
  {
    name: 'uses the first literal operand as the text pattern',
    argv: ['rg', '--', '-x', 'input.txt'],
    stdout: '-x\n', stderr: '', exitCode: 0,
  },
  {
    name: 'uses the first literal operand as the JSON pattern',
    argv: ['rg', '--json', '--', '-x', 'input.txt'],
    stdout: jsonMatch, stderr: '', exitCode: 0,
  },
  {
    name: 'keeps a dash-prefixed path after an explicit pattern',
    argv: ['rg', '-e', 'marker', '--', '-x'],
    stdout: 'marker\n', stderr: '', exitCode: 0,
  },
  {
    name: 'keeps every literal operand as a path in files mode',
    argv: ['rg', '--files', '--', '-x'],
    stdout: '-x\n', stderr: '', exitCode: 0,
  },
];

async function fileHex(work, filename) {
  try { return (await readFile(join(work, filename))).toString('hex'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

for (const entry of cases) {
  test('rg option terminator: ' + entry.name, { timeout: 10000 }, async t => {
    let root, runtime;
    t.after(async () => {
      try { await runtime?.dispose(); }
      finally { if (root) await rm(root, { recursive: true, force: true }); }
    });
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
      assert.equal(process.platform, 'openharmony');
      assert.equal(typeof globalThis.WebAssembly, 'undefined');
      assert(process.execArgv.includes('--jitless'));
    }
    root = await mkdtemp(join(tmpdir(), 'ohos-rg-option-terminator-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [filename, bytes] of Object.entries(inputs)) await writeFile(join(work, filename), bytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: entry.argv, cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort(), inputHex = {}, inputUnchanged = {};
    for (const [filename, bytes] of Object.entries(inputs)) {
      inputHex[filename] = await fileHex(work, filename);
      inputUnchanged[filename] = inputHex[filename] === bytes.toString('hex');
    }
    const actual = { exitCode: result.exitCode,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex') };
    t.diagnostic(JSON.stringify({ argv: entry.argv, cwd: work, ...actual, signal: result.signal,
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, inputHex, inputUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(result.signal, null);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, Object.keys(inputs).sort());
    assert.deepEqual(inputUnchanged, Object.fromEntries(Object.keys(inputs).map(filename => [filename, true])));
    // Keep all semantic expectations last so before failures retain full observations.
    assert.deepEqual(actual, { exitCode: entry.exitCode,
      stdoutHex: Buffer.from(entry.stdout).toString('hex'),
      stderrHex: Buffer.from(entry.stderr).toString('hex') });
  });
}
