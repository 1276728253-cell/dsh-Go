import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// The second operand is an output destination; only ignore-case output is text.
const cases = [
  {
    name: 'creates output with raw bytes', command: 'uniq in.bin new.bin',
    inputs: { 'in.bin': Buffer.from('00ff0a00ff0a800a', 'hex') },
    outputName: 'new.bin', expectedOutput: Buffer.from('00ff0a800a', 'hex'),
  },
  {
    name: 'writes ignore-case UTF-8 and truncates the old tail',
    command: 'uniq -i in.txt out.txt',
    inputs: { 'in.txt': Buffer.from('É\né\nZ\nz\n') },
    outputName: 'out.txt', initialOutput: Buffer.from('old-output-tail\n'),
    expectedOutput: Buffer.from('c3890a5a0a', 'hex'),
  },
  {
    name: 'truncates output for empty input', command: 'uniq empty.txt out.txt',
    inputs: { 'empty.txt': Buffer.alloc(0) },
    outputName: 'out.txt', initialOutput: Buffer.from('stale\n'),
    expectedOutput: Buffer.alloc(0),
  },
  {
    name: 'keeps exact dash as stdout', command: 'uniq in.txt -',
    inputs: { 'in.txt': Buffer.from('a\na\nb\n') },
    outputName: '-', expectedOutput: null, stdout: Buffer.from('a\nb\n'),
  },
  {
    name: 'keeps ordinary stdout and four-column counts', command: 'uniq -c in.txt',
    inputs: { 'in.txt': Buffer.from('a\na\nb\n') },
    outputName: null, expectedOutput: null, stdout: Buffer.from('   2 a\n   1 b\n'),
  },
  {
    name: 'rejects a third operand before writing', command: 'uniq in.txt out.txt extra.txt',
    inputs: { 'in.txt': Buffer.from('a\na\n'), 'extra.txt': Buffer.from('more\n') },
    outputName: 'out.txt', initialOutput: Buffer.from('tail\n'),
    expectedOutput: Buffer.from('tail\n'), exitCode: 1,
    stderr: "uniq: extra operand 'extra.txt'\n",
  },
];

async function fileHex(work, filename) {
  if (filename === null) return null;
  try { return (await readFile(join(work, filename))).toString('hex'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

for (const entry of cases) {
  test('uniq output file: ' + entry.name, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-uniq-output-file-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    const inputs = Object.entries(entry.inputs);
    for (const [filename, bytes] of inputs) await writeFile(join(work, filename), bytes);
    if (entry.initialOutput !== undefined) {
      await writeFile(join(work, entry.outputName), entry.initialOutput);
    }
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', entry.command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort(), inputHex = {}, inputUnchanged = {};
    for (const [filename, bytes] of inputs) {
      inputHex[filename] = await fileHex(work, filename);
      inputUnchanged[filename] = inputHex[filename] === bytes.toString('hex');
    }
    const actual = { exitCode: result.exitCode,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      outputHex: await fileHex(work, entry.outputName), names };
    // Missing output is a product result, not an observational read failure.
    t.diagnostic(JSON.stringify({ command: entry.command, ...actual, signal: result.signal,
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, inputHex, inputUnchanged,
      outputInitialHex: entry.initialOutput?.toString('hex') ?? null,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(result.signal, null);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(inputUnchanged, Object.fromEntries(inputs.map(([filename]) => [filename, true])));
    const expectedNames = inputs.map(([filename]) => filename);
    if (entry.expectedOutput !== null) expectedNames.push(entry.outputName);
    assert.deepEqual(actual, {
      exitCode: entry.exitCode ?? 0,
      stdoutHex: (entry.stdout ?? Buffer.alloc(0)).toString('hex'),
      stderrHex: Buffer.from(entry.stderr ?? '').toString('hex'),
      outputHex: entry.expectedOutput?.toString('hex') ?? null,
      names: expectedNames.sort(),
    });
  });
}
