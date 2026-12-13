import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './git-owned-fixture.mjs';

// Native Git recorded byte outputs, independent of the OH formatting helper.
const oracle = JSON.parse(await readFile(new URL('./git-path-output-oracle.json', import.meta.url), 'utf8'));
for (const sample of oracle.cases) {
  test(`Git path fields preserve native quoting and NUL bytes: core.quotePath=${JSON.stringify(sample.quotePath)}`, async t => {
    const f = await fixture(t);
    await f.run(['init']);
    for (const name of oracle.names) await writeFile(join(f.dir, name), 'content\n');
    await f.run(['add', '--all']);
    if (sample.quotePath === '-1') {
      // The existing OH setter rejects dash-prefixed values. A repository may
      // nevertheless already contain Git's valid signed boolean integer.
      const config = join(f.dir, '.git/config');
      await writeFile(config, await readFile(config, 'utf8') + '\n[core]\n\tquotePath = -1\n');
    } else if (sample.quotePath !== null) await f.run(['config', 'core.quotePath', sample.quotePath]);
    for (const expected of sample.results) {
      const actual = await f.run(expected.args);
      assert.equal(actual.exitCode, expected.exitCode, expected.args.join(' '));
      assert.equal(actual.stderr, expected.stderr, expected.args.join(' '));
      assert.deepEqual(Buffer.from(actual.stdout), Buffer.from(expected.stdout), expected.args.join(' '));
    }
  });
}

// Native patch path headers, not hunk/index formatting, define this comparison.
const patchOracle = JSON.parse(await readFile(new URL('./git-patch-output-oracle.json', import.meta.url), 'utf8'));
for (const sample of patchOracle.cases) for (const cached of [false, true]) {
  test(`Git text patch path: ${JSON.stringify(sample.name)} cached=${cached} quotePath=${sample.quotePath}`, async t => {
    const f = await fixture(t);
    await f.run(['init']);
    await writeFile(join(f.dir, sample.name), patchOracle.old);
    await f.run(['add', '--all']); await f.run(['commit', '-m', 'base']);
    if (sample.quotePath !== null) await f.run(['config', 'core.quotePath', sample.quotePath]);
    await writeFile(join(f.dir, sample.name), patchOracle.new);
    if (cached) await f.run(['add', '--all']);
    const result = await f.run(['diff', ...(cached ? ['--cached'] : []), '--', sample.name]);
    const headers = result.stdout.split('\n').filter(line => /^(diff --git |--- |\+\+\+ )/.test(line));
    assert.equal(headers.length, 3);
    for (let index = 0; index < headers.length; index++) {
      // jsdiff permits an empty tab-delimited timestamp after a file header.
      assert(headers[index] === sample.headers[index] || (index > 0 && headers[index] === sample.headers[index] + '\t'),
        JSON.stringify({ actual: headers[index], expected: sample.headers[index] }));
    }
  });
}

// Equal binary contents retain mode headers without a content-change diagnostic.
// Each query starts after its own intentional mutation; collect both before assertions.
test('Git binary mode-only patch preserves content equality', async t => {
  const { createHash } = await import('node:crypto');
  const { chmod, lstat } = await import('node:fs/promises');
  const { executeGit } = await import('./git-owned-fixture.mjs');
  const name = 'binary.bin';
  const oldContent = Buffer.from('0041', 'hex');
  const newContent = Buffer.from('0042', 'hex');
  const expected = {
    A: Buffer.from('diff --git a/binary.bin b/binary.bin\nold mode 100644\nnew mode 100755\n', 'utf8'),
    B: Buffer.from('Binary files a/binary.bin and b/binary.bin differ\n', 'utf8'),
  };
  const pack = data => ({
    bytes: data.length, hex: data.toString('hex'),
    sha256: createHash('sha256').update(data).digest('hex'),
  });
  const marker = Buffer.from('Binary files ', 'ascii');
  const diagnostic = data => {
    const start = data.indexOf(marker);
    const next = start < 0 ? -1 : data.indexOf(marker, start + marker.length);
    return { start, next, tail: start < 0 ? null : pack(data.subarray(start)) };
  };

  const f = await fixture(t);
  const file = join(f.dir, name);
  const userFile = async () => {
    const stat = await lstat(file);
    return {
      regular: stat.isFile(), mode: stat.mode, size: stat.size,
      dev: stat.dev, ino: stat.ino, nlink: stat.nlink, uid: stat.uid, gid: stat.gid,
      mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
      content: pack(await readFile(file)),
    };
  };
  const snapshot = async () => ({
    userFile: await userFile(),
    index: pack(await readFile(join(f.dir, '.git', 'index'))),
    ownedRecords: await f.records(),
  });
  const setups = [];
  const setup = async args => {
    const result = await f.run(args);
    setups.push({ args, result });
  };
  await setup(['init']);
  await setup(['config', 'core.filemode', 'true']);
  await writeFile(file, oldContent, { mode: 0o644 });
  await chmod(file, 0o644);
  const stagedFile = await userFile();
  await setup(['add', '--all']);
  await setup(['commit', '-m', 'base']);
  await chmod(file, 0o755);

  const observations = [];
  for (const query of [{ id: 'A', args: ['diff'] }, { id: 'B', args: ['diff'] }]) {
    if (query.id === 'B') await writeFile(file, newContent);
    // A starts after chmod; B starts after the 0042 overwrite, still executable.
    const initial = await snapshot();
    const result = await executeGit(query.args, { ...f.ctx });
    const stdout = Buffer.from(result.stdout, 'utf8');
    observations.push({
      ...query, initial,
      result: { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
      stdout: pack(stdout), binaryDiagnostic: diagnostic(stdout),
      files: await snapshot(),
    });
  }
  t.diagnostic(JSON.stringify({
    kind: 'binary-mode-only', name, oldContent: pack(oldContent), newContent: pack(newContent),
    setups, stagedFile,
    expected: Object.fromEntries(Object.entries(expected).map(([id, value]) => [id, pack(value)])),
    observations,
  }));
  assert.equal(observations.length, 2);
  assert.equal(setups.length, 4);
  assert.equal(expected.A.length, 69);
  assert.equal(expected.B.length, 50);
  const assertSuccess = observation => {
    assert.equal(observation.result.exitCode, 0, observation.id + ': diff exit');
    assert.equal(observation.result.stderr, '', observation.id + ': diff stderr');
  };

  // The content-change control and every invariant precede the mode-only target.
  const control = observations[1];
  assertSuccess(control);
  assert(control.binaryDiagnostic.start >= 0, 'B: binary diagnostic marker exists');
  assert.equal(control.binaryDiagnostic.next, -1, 'B: binary diagnostic marker is unique');
  assert.deepEqual(Buffer.from(control.result.stdout, 'utf8').subarray(control.binaryDiagnostic.start),
    expected.B, 'B: complete binary-content diagnostic suffix');
  assert.equal(stagedFile.regular, true, 'SETUP_ERROR: initial ordinary file');
  assert.equal(stagedFile.mode & 0o7777, 0o644, 'SETUP_ERROR: explicit 0644 before add/commit');
  assert.deepEqual(stagedFile.content, pack(oldContent), 'SETUP_ERROR: committed 0041 bytes');
  for (const observation of observations) {
    assertSuccess(observation);
    assert.equal(observation.initial.userFile.regular, true, observation.id + ': ordinary file');
    assert.equal(observation.initial.userFile.mode & 0o7777, 0o755, observation.id + ': executable phase');
    assert.equal(observation.initial.userFile.size, 2, observation.id + ': two content bytes');
    assert.deepEqual(observation.initial.userFile.content,
      pack(observation.id === 'A' ? oldContent : newContent), observation.id + ': phase input bytes');
    assert.deepEqual(observation.initial.ownedRecords, [], observation.id + ': ownership initially empty');
    assert.deepEqual(observation.files.ownedRecords, [], observation.id + ': ownership remains empty');
    assert.deepEqual(observation.files, observation.initial,
      observation.id + ': own phase file metadata/content/index/ledger unchanged');
  }
  assert.deepEqual(observations[1].initial.index, observations[0].initial.index,
    'intentional worktree mutation does not stage or change index bytes');
  assert.deepEqual(Buffer.from(observations[0].result.stdout, 'utf8'), expected.A,
    'A: whole mode-only patch preserves content equality');
});
