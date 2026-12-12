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

test('Git rename path fields preserve quoting and NUL bytes', async t => {
  const [{ rename, lstat }, { createHash }, { executeGit }] = await Promise.all([
    import('node:fs/promises'),
    import('node:crypto'),
    import('./git-owned-fixture.mjs'),
  ]);
  const f = await fixture(t);
  const oldName = 'old\t左\n🙂.txt';
  const newName = 'new\t右\né.txt';
  const content = Buffer.from('same content\n');
  const pack = value => {
    const bytes = Buffer.from(value);
    return {
      bytes: bytes.length,
      hex: bytes.toString('hex'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  };
  const setup = [];
  const setupRun = async args => {
    const result = await f.run(args);
    setup.push({
      args, exitCode: result.exitCode,
      stdout: pack(result.stdout), stderr: pack(result.stderr),
    });
  };
  const snapshot = async () => ({
    content: pack(await readFile(join(f.dir, newName))),
    oldMissing: await lstat(join(f.dir, oldName)).then(
      () => false,
      error => {
        if (error.code === 'ENOENT') return true;
        throw error;
      },
    ),
    index: pack(await readFile(join(f.dir, '.git/index'))),
    ownedRecords: Object.keys(await f.records()).length,
  });

  await setupRun(['init']);
  await writeFile(join(f.dir, oldName), content);
  await setupRun(['add', '--all']);
  await setupRun(['commit', '-m', 'base']);
  await rename(join(f.dir, oldName), join(f.dir, newName));
  await setupRun(['add', '--all']);
  const initial = await snapshot();

  // Independent literal expectations; no production quoting helper is used.
  const samples = [
    {
      quotePath: null,
      oldQuoted: '"old\\t\\345\\267\\246\\n\\360\\237\\231\\202.txt"',
      newQuoted: '"new\\t\\345\\217\\263\\n\\303\\251.txt"',
    },
    {
      quotePath: 'false',
      oldQuoted: '"old\\t左\\n🙂.txt"',
      newQuoted: '"new\\t右\\né.txt"',
    },
  ];
  const observations = [];
  for (const sample of samples) {
    if (sample.quotePath !== null)
      await setupRun(['config', 'core.quotePath', sample.quotePath]);
    for (const [kind, flags] of [
      ['patch', []],
      ['numstat', ['--numstat']],
      ['nul', ['--numstat', '-z']],
    ]) {
      const args = ['diff', '--cached', '-M', ...flags];
      const result = await executeGit(args, { ...f.ctx });
      observations.push({
        quotePath: sample.quotePath, kind, args,
        exitCode: result.exitCode,
        stdout: pack(result.stdout),
        stderr: pack(result.stderr),
        files: await snapshot(),
      });
    }
  }
  t.diagnostic(JSON.stringify({
    fixtureRoot: f.root, repository: f.dir,
    oldName, newName, input: pack(content),
    setup, initial, observations,
  }));

  assert.equal(observations.length, 6);
  const success = row => {
    assert.equal(row.exitCode, 0, JSON.stringify(row.args));
    assert.equal(row.stderr.hex, '', JSON.stringify(row.args));
  };
  const nulExpected = Buffer.from('0\t0\t\0' + oldName + '\0' + newName + '\0');
  for (const row of observations.filter(row => row.kind === 'nul')) {
    success(row);
    assert.deepEqual(Buffer.from(row.stdout.hex, 'hex'), nulExpected);
  }

  for (const row of observations) {
    assert.deepEqual(row.files.content, pack(content));
    assert.equal(row.files.oldMissing, true);
    assert.deepEqual(row.files.index, initial.index);
    assert.equal(row.files.ownedRecords, 0);
  }

  for (const row of observations.filter(row => row.kind !== 'nul')) {
    success(row);
    const sample = samples.find(value => value.quotePath === row.quotePath);
    const bytes = Buffer.from(row.stdout.hex, 'hex');
    if (row.kind === 'numstat') {
      const expected = Buffer.from('0\t0\t' + sample.oldQuoted + ' => ' + sample.newQuoted + '\n');
      assert.deepEqual(bytes, expected);
    } else {
      const lines = bytes.toString('utf8').split('\n')
        .filter(line => /^(rename from |rename to )/.test(line));
      assert.equal(lines.length, 2);
      const expected = Buffer.from('rename from ' + sample.oldQuoted + '\nrename to ' + sample.newQuoted + '\n');
      assert.deepEqual(Buffer.from(lines.join('\n') + '\n'), expected);
    }
  }
});
