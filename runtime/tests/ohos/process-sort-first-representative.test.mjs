import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const plain = 'b z\na y\nb a\na x\nc q\n';
const multiple = 'b 2 z\na 2 y\nb 2 a\na 1 z\na 2 a\na 1 a\nc 1 q\n';
const first = 'a y\nb z\nc q\n';
const cases = [
  {
    name: 'keeps the first input for one string key',
    command: 'sort -u -k1,1 input.txt', input: plain, stdout: first,
  },
  {
    name: 'keeps the first input for two string keys',
    command: 'sort -u -k1,1 -k2,2 input.txt', input: multiple,
    stdout: 'a 1 z\na 2 y\nb 2 z\nc 1 q\n',
  },
  {
    name: 'keeps the non-unique whole-line fallback',
    command: 'sort -k1,1 input.txt', input: plain,
    stdout: 'a x\na y\nb a\nb z\nc q\n',
  },
  {
    name: 'keeps explicit stable unique behavior',
    command: 'sort -s -u -k1,1 input.txt', input: plain, stdout: first,
  },
];

async function fileHex(path) {
  try { return (await readFile(path)).toString('hex'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

for (const entry of cases) {
  test('sort first representative: ' + entry.name, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-sort-first-representative-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    const input = Buffer.from(entry.input), inputPath = join(work, 'input.txt');
    await writeFile(inputPath, input);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', entry.command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort(), inputHex = await fileHex(inputPath);
    const inputUnchanged = inputHex === input.toString('hex');
    const actual = { exitCode: result.exitCode,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'), names };
    t.diagnostic(JSON.stringify({ command: entry.command, ...actual, signal: result.signal,
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, inputHex, inputUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(result.signal, null);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.equal(inputUnchanged, true);
    // Keep semantic expectations last so before failures retain complete observations.
    assert.deepEqual(actual, { exitCode: 0, stdoutHex: Buffer.from(entry.stdout).toString('hex'),
      stderrHex: '', names: ['input.txt'] });
  });
}
