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

// Numstat counts raw file lines; distinct invalid UTF-8 bytes must remain distinct.
test('Git numstat preserves byte identity for non-UTF8 text', async t => {
  const { createHash } = await import('node:crypto');
  const { chmod, lstat } = await import('node:fs/promises');
  const { executeGit } = await import('./git-owned-fixture.mjs');
  const inputs = [
    { name: 'bad.txt', old: Buffer.from('ff0a', 'hex'), next: Buffer.from('fe0a', 'hex') },
    { name: 'utf8.txt', old: Buffer.from('甲\n', 'utf8'), next: Buffer.from('乙\n', 'utf8') },
  ];
  const args = ['diff', '--numstat', '-z'];
  const expected = Buffer.from('1\t1\tbad.txt\0' + '1\t1\tutf8.txt\0', 'ascii');
  const controlName = Buffer.from('utf8.txt', 'ascii');
  const controlExpected = Buffer.from('1\t1\tutf8.txt\0', 'ascii');
  const pack = data => ({
    bytes: data.length, hex: data.toString('hex'),
    sha256: createHash('sha256').update(data).digest('hex'),
  });
  const recordsOf = data => {
    const records = [];
    let start = 0;
    for (;;) {
      const end = data.indexOf(0, start);
      if (end < 0) break;
      const record = data.subarray(start, end + 1);
      const first = record.indexOf(9);
      const second = first < 0 ? -1 : record.indexOf(9, first + 1);
      records.push({ start, end, first, second,
        pathHex: second < 0 ? null : record.subarray(second + 1, record.length - 1).toString('hex'),
        record: pack(record) });
      start = end + 1;
    }
    return { records, trailing: pack(data.subarray(start)) };
  };

  const f = await fixture(t);
  const userFile = async name => {
    const file = join(f.dir, name);
    const stat = await lstat(file);
    return {
      regular: stat.isFile(), mode: stat.mode, size: stat.size,
      dev: stat.dev, ino: stat.ino, nlink: stat.nlink, uid: stat.uid, gid: stat.gid,
      mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
      content: pack(await readFile(file)),
    };
  };
  const snapshot = async () => ({
    userFiles: Object.fromEntries(await Promise.all(inputs.map(async input =>
      [input.name, await userFile(input.name)]))),
    index: pack(await readFile(join(f.dir, '.git', 'index'))),
    ownedRecords: await f.records(),
  });
  const setups = [];
  const setup = async setupArgs => {
    const result = await f.run(setupArgs);
    setups.push({ args: setupArgs, result });
  };
  await setup(['init']);
  const stagedFiles = {};
  for (const input of inputs) {
    const file = join(f.dir, input.name);
    await writeFile(file, input.old, { mode: 0o644 });
    await chmod(file, 0o644);
    stagedFiles[input.name] = await userFile(input.name);
  }
  await setup(['add', '--all']);
  await setup(['commit', '-m', 'base']);
  for (const input of inputs) await writeFile(join(f.dir, input.name), input.next);
  // One baseline, after both intended worktree writes and before the only query.
  const initial = await snapshot();
  const result = await executeGit(args, { ...f.ctx });
  const stdout = Buffer.from(result.stdout, 'utf8');
  const parsed = recordsOf(stdout);
  const observation = {
    args, result: { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
    stdout: pack(stdout), parsed, files: await snapshot(),
  };
  t.diagnostic(JSON.stringify({
    kind: 'numstat-byte-identity',
    inputs: inputs.map(input => ({ name: input.name, old: pack(input.old), next: pack(input.next) })),
    setups, stagedFiles, initial,
    expected: pack(expected), controlExpected: pack(controlExpected), observation,
  }));
  assert.equal(setups.length, 3);
  assert.equal(expected.length, 25);
  assert.equal(controlExpected.length, 13);
  assert.equal(result.exitCode, 0, 'numstat exit');
  assert.equal(result.stderr, '', 'numstat stderr');

  // Assert the real UTF-8 control and all invariants before the complete target.
  const control = parsed.records.filter(record => record.pathHex === controlName.toString('hex'));
  assert.equal(control.length, 1, 'one UTF-8 control record');
  assert.deepEqual(stdout.subarray(control[0].start, control[0].end + 1), controlExpected,
    'UTF-8 control: complete 1/1 record with NUL');
  for (const input of inputs) {
    const staged = stagedFiles[input.name];
    assert.equal(staged.regular, true, input.name + ': SETUP_ERROR: initial ordinary file');
    assert.equal(staged.mode & 0o7777, 0o644, input.name + ': SETUP_ERROR: initial 0644');
    assert.deepEqual(staged.content, pack(input.old), input.name + ': SETUP_ERROR: staged old bytes');
    const before = initial.userFiles[input.name];
    assert.equal(before.regular, true, input.name + ': ordinary query input');
    assert.equal(before.mode & 0o7777, 0o644, input.name + ': query mode');
    assert.equal(before.size, input.next.length, input.name + ': query size');
    assert.deepEqual(before.content, pack(input.next), input.name + ': query bytes');
  }
  assert.deepEqual(initial.ownedRecords, [], 'ownership initially empty');
  assert.deepEqual(observation.files.ownedRecords, [], 'ownership remains empty');
  assert.deepEqual(observation.files, initial, 'both files/index/ledger unchanged by numstat');
  assert.equal(parsed.trailing.bytes, 0, 'complete NUL-terminated output');
  assert.deepEqual(stdout, expected, 'whole numstat preserves both byte-distinct line changes');
});
