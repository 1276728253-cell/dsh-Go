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

// The tree entry metadata and blob ID come from the fixed file bytes.
// These expected path bytes are independent of the platform quoting helper.
test('Git ls-tree path fields preserve quoting and NUL bytes', async t => {
  const { createHash } = await import('node:crypto');
  const { lstat } = await import('node:fs/promises');
  const { executeGit } = await import('./git-owned-fixture.mjs');
  const name = 'a\tb\n中.txt';
  const content = Buffer.from('hello\n', 'utf8');
  const knownOid = 'ce013625030ba8dba906f756967f9e9ca394464a';
  const blob = Buffer.concat([Buffer.from('blob ' + content.length + '\0', 'ascii'), content]);
  assert.equal(content.length, 6);
  assert.equal(createHash('sha1').update(blob).digest('hex'), knownOid);

  const prefix = '100644 blob ' + knownOid;
  const ordinaryPrefix = prefix + '\t';
  // A field separator plus the seven-column decimal size field.
  const longPrefix = prefix + '       6\t';
  const defaultName = '"a\\tb\\n\\344\\270\\255.txt"';
  const falseName = '"a\\tb\\n中.txt"';
  const expected = {
    A: Buffer.from(ordinaryPrefix + defaultName + '\n', 'utf8'),
    B: Buffer.from(ordinaryPrefix + falseName + '\n', 'utf8'),
    C: Buffer.from(longPrefix + falseName + '\n', 'utf8'),
    D: Buffer.concat([Buffer.from(longPrefix, 'ascii'), Buffer.from(name, 'utf8'), Buffer.from([0])]),
  };
  const queries = [
    { id: 'A', quotePath: null, args: ['ls-tree', 'HEAD'], control: false },
    { id: 'B', quotePath: 'false', args: ['ls-tree', 'HEAD'], control: false },
    { id: 'C', quotePath: 'false', args: ['ls-tree', '-l', 'HEAD'], control: false },
    { id: 'D', quotePath: 'false', args: ['ls-tree', '-l', '-z', 'HEAD'], control: true },
  ];
  const pack = data => ({
    bytes: data.length, hex: data.toString('hex'),
    sha256: createHash('sha256').update(data).digest('hex'),
  });
  const f = await fixture(t);
  await f.run(['init']);
  const file = join(f.dir, name);
  await writeFile(file, content, { mode: 0o644 });
  await f.run(['add', '--all']);
  await f.run(['commit', '-m', 'base']);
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
  const initial = await snapshot();
  assert.equal(initial.userFile.regular, true, 'fixture must contain an ordinary file');
  assert.equal(initial.userFile.mode & 0o111, 0, 'fixture must have no execute bit');
  assert.equal(initial.userFile.size, content.length);
  assert.deepEqual(initial.userFile.content, pack(content));
  assert.equal(Object.keys(initial.ownedRecords).length, 0, 'setup releases index ownership');

  const observations = [];
  let currentQuotePath = null;
  for (const query of queries) {
    if (query.quotePath !== currentQuotePath) {
      await f.run(['config', 'core.quotePath', 'false']);
      currentQuotePath = query.quotePath;
    }
    // Do not use f.run here: a target result must not assert before all four queries.
    const result = await executeGit(query.args, { ...f.ctx });
    observations.push({
      ...query,
      result: { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
      stdout: pack(Buffer.from(result.stdout, 'utf8')),
      files: await snapshot(),
    });
  }
  t.diagnostic(JSON.stringify({
    name, content: pack(content), knownOid, initial,
    expected: Object.fromEntries(Object.entries(expected).map(([id, value]) => [id, pack(value)])),
    observations,
  }));
  assert.equal(observations.length, 4);
  const assertOutput = observation => {
    const label = observation.id + ': ' + observation.args.join(' ');
    assert.equal(observation.result.exitCode, 0, label + ' exit');
    assert.equal(observation.result.stderr, '', label + ' stderr');
    assert.deepEqual(Buffer.from(observation.result.stdout, 'utf8'), expected[observation.id], label + ' bytes');
  };

  // Establish the unchanged NUL control before judging the three quoting targets.
  assertOutput(observations[3]);
  for (const observation of observations) {
    assert.deepEqual(observation.files, initial, observation.id + ': file/index/ownership unchanged');
    assert.equal(Object.keys(observation.files.ownedRecords).length, 0, observation.id + ': ownership released');
  }
  for (const observation of observations.slice(0, 3)) assertOutput(observation);
});
