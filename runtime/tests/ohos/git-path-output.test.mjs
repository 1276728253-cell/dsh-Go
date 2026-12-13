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

// Compare the complete binary diagnostic suffix, not the unrelated patch index.
// Byte offsets preserve LF inside a currently unquoted pathname.
test('Git binary diff path diagnostics preserve quoting and NUL numstat', async t => {
  const { createHash } = await import('node:crypto');
  const { lstat } = await import('node:fs/promises');
  const { executeGit } = await import('./git-owned-fixture.mjs');
  const name = 'a\tb\n中.bin';
  const oldContent = Buffer.from('0041', 'hex');
  const newContent = Buffer.from('0042', 'hex');
  const expected = {
    A: Buffer.from('Binary files "a/a\\tb\\n\\344\\270\\255.bin" and "b/a\\tb\\n\\344\\270\\255.bin" differ\n', 'utf8'),
    B: Buffer.from('Binary files "a/a\\tb\\n中.bin" and "b/a\\tb\\n中.bin" differ\n', 'utf8'),
    C: Buffer.concat([Buffer.from('-\t-\t', 'ascii'), Buffer.from(name, 'utf8'), Buffer.from([0])]),
  };
  const queries = [
    { id: 'A', quotePath: null, args: ['diff'], control: false },
    { id: 'B', quotePath: 'false', args: ['diff'], control: false },
    { id: 'C', quotePath: 'false', args: ['diff', '--numstat', '-z'], control: true },
  ];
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
  await f.run(['init']);
  const file = join(f.dir, name);
  await writeFile(file, oldContent, { mode: 0o644 });
  await f.run(['add', '--all']);
  await f.run(['commit', '-m', 'base']);
  await writeFile(file, newContent);
  const snapshot = async () => {
    const stat = await lstat(file);
    return {
      userFile: {
        regular: stat.isFile(), mode: stat.mode, size: stat.size,
        dev: stat.dev, ino: stat.ino, nlink: stat.nlink, uid: stat.uid, gid: stat.gid,
        mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
        content: pack(await readFile(file)),
      },
      index: pack(await readFile(join(f.dir, '.git', 'index'))),
      ownedRecords: await f.records(),
    };
  };
  // This baseline is after the worktree change to 0042, with 0041 still staged.
  const initial = await snapshot();
  assert.equal(initial.userFile.regular, true, 'fixture must contain an ordinary file');
  assert.equal(initial.userFile.mode & 0o111, 0, 'fixture must have no execute bit');
  assert.equal(initial.userFile.size, newContent.length);
  assert.deepEqual(initial.userFile.content, pack(newContent));
  assert.equal(Object.keys(initial.ownedRecords).length, 0, 'setup releases index ownership');

  const observations = [];
  let currentQuotePath = null;
  for (const query of queries) {
    if (query.quotePath !== currentQuotePath) {
      await f.run(['config', 'core.quotePath', 'false']);
      currentQuotePath = query.quotePath;
    }
    // Direct execution keeps output assertions after all three observations.
    const result = await executeGit(query.args, { ...f.ctx });
    const stdout = Buffer.from(result.stdout, 'utf8');
    observations.push({
      ...query,
      result: { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
      stdout: pack(stdout),
      binaryDiagnostic: query.control ? null : diagnostic(stdout),
      files: await snapshot(),
    });
  }
  t.diagnostic(JSON.stringify({
    name, oldContent: pack(oldContent), newContent: pack(newContent), initial,
    expected: Object.fromEntries(Object.entries(expected).map(([id, value]) => [id, pack(value)])),
    observations,
  }));
  assert.equal(observations.length, 3);
  const assertSuccess = observation => {
    const label = observation.id + ': ' + observation.args.join(' ');
    assert.equal(observation.result.exitCode, 0, label + ' exit');
    assert.equal(observation.result.stderr, '', label + ' stderr');
  };

  const control = observations[2];
  assertSuccess(control);
  assert.deepEqual(Buffer.from(control.result.stdout, 'utf8'), expected.C, 'C: complete NUL numstat bytes');
  for (const observation of observations) {
    assert.deepEqual(observation.files, initial, observation.id + ': file/index/ownership unchanged');
    assert.equal(Object.keys(observation.files.ownedRecords).length, 0, observation.id + ': ownership released');
  }
  for (const observation of observations.slice(0, 2)) {
    assertSuccess(observation);
    const selection = observation.binaryDiagnostic;
    assert(selection.start >= 0, observation.id + ': binary diagnostic marker exists');
    assert.equal(selection.next, -1, observation.id + ': binary diagnostic marker is unique');
    const stdout = Buffer.from(observation.result.stdout, 'utf8');
    assert.deepEqual(stdout.subarray(selection.start), expected[observation.id],
      observation.id + ': complete binary diagnostic suffix including pathname LF');
  }
});
