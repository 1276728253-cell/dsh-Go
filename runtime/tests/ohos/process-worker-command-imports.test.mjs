import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const prefix = '@@DSH_GO_WORKER_COMMAND_IMPORTS@@';
const files = { 'note.txt': Buffer.from('needle\n'), 'other.log': Buffer.from('other\n') };
const cases = [
  ['printf', ['bash', '-c', "printf 'plain\\n'"], 'plain\n', false, false],
  ['rg', ['rg', '--files', '--glob=*.txt', '--sort=path', '--', '.'], './note.txt\n', true, false],
  ['git', ['git', '--version'], 'git version isomorphic-git/1.44.9 (OHOS subset)\n', false, true],
];

for (const [probe, argv, expectedOut, needsRg, needsGit] of cases) {
  test(`worker command imports: ${probe}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-worker-imports-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [path, bytes] of Object.entries(files)) await writeFile(join(work, path), bytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv, cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', DSH_GO_TEST_WORKER_COMMAND_IMPORTS: probe },
      signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 2 * 1024 * 1024 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    let inputUnchanged = true;
    for (const [path, bytes] of Object.entries(files)) inputUnchanged &&= (await readFile(join(work, path))).equals(bytes);
    const records = [], commandErrors = [];
    let parseError;
    const lines = stderr.bytes.toString('utf8').split('\n');
    for (const line of lines.slice(0, -1)) {
      if (!line.startsWith(prefix)) { commandErrors.push(line + '\n'); continue; }
      try { records.push(JSON.parse(line.slice(prefix.length))); }
      catch (error) { parseError ??= error.message; }
    }
    if (lines.at(-1) !== '') commandErrors.push(lines.at(-1));
    const loaded = records.filter(row => row.kind === 'load');
    const unique = new Map(loaded.map(row => [row.url, row]));
    const urls = [...unique.keys()];
    const seen = {
      rg: urls.some(url => url.endsWith('/runtime/ohos/process/rg.mjs')),
      rgSelect: urls.some(url => url.endsWith('/runtime/ohos/process/rg-select.mjs')),
      privateRe2: urls.some(url => url.endsWith('/runtime/ohos/process/build/re2js-unicode.mjs')),
      git: urls.some(url => url.endsWith('/runtime/ohos/process/git.mjs')),
      isomorphicGit: urls.some(url => url.includes('/node_modules/isomorphic-git/')),
      diff: urls.some(url => url.includes('/node_modules/diff/')),
    };
    const unknownSourceUrls = [...unique.values()].filter(row => row.sourceBytes === null).map(row => row.url);
    const knownSourceBytes = [...unique.values()].reduce((sum, row) => sum + (Number.isSafeInteger(row.sourceBytes) ? row.sourceBytes : 0), 0);
    // Preserve the complete raw collector and actual state before expectations.
    t.diagnostic(JSON.stringify({ probe, argv, exitCode: result.exitCode, signal: result.signal,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, inputUnchanged,
      loads: loaded.length, uniqueFiles: unique.size, knownSourceBytes, unknownSourceUrls, seen,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, Object.keys(files).sort()); assert.equal(inputUnchanged, true);
    assert.deepEqual({ exitCode: result.exitCode, signal: result.signal, stdout: stdout.bytes,
      stderr: commandErrors.join('') }, { exitCode: 0, signal: null, stdout: Buffer.from(expectedOut), stderr: '' });
    assert.equal(parseError, undefined);
    assert.equal(records[0]?.kind, 'begin', 'missing active observer start');
    assert.equal(records.at(-1)?.kind, 'end', 'missing complete observer end');
    assert.equal(records.length, loaded.length + 2);
    assert.equal(records.at(-1).loads, loaded.length);
    assert.equal(records.at(-1).uniqueFiles, unique.size);
    assert(records.every(row => row.probe === probe));
    assert(urls.includes(new URL('../../ohos/process/worker.mjs', import.meta.url).href), 'actual Worker entry was observed');
    for (const row of loaded) {
      assert.equal(new URL(row.url).protocol, 'file:');
      assert.equal(typeof row.format, 'string');
      assert(row.sourceBytes === null || Number.isSafeInteger(row.sourceBytes) && row.sourceBytes >= 0);
      assert.deepEqual(row, unique.get(row.url), 'repeat loads must retain the same recorded identity');
    }
    // Only after functional, lifetime and observation guards compare demand.
    assert.deepEqual(seen, { rg: needsRg, rgSelect: needsRg, privateRe2: needsRg,
      git: needsGit, isomorphicGit: needsGit, diff: needsGit });
  });
}
