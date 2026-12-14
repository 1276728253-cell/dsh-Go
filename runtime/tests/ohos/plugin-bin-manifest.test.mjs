import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beginTransaction } from '../../ohos/plugins/store.mjs';
import { runProfileOperation } from '../../ohos/plugins/installer.mjs';
import { tarFile } from './plugin-package-fixture.mjs';

// Registry metadata is normalized by npm independently of the archived manifest.
const cases = [
  { label: 'unscoped string shorthand', name: 'bin-fixture',
    locked: { bin: { 'bin-fixture': 'bin.mjs' } }, archived: { bin: './bin.mjs' } },
  { label: 'scoped string shorthand', name: '@fixture/tool',
    locked: { bin: { tool: 'bin.mjs' } }, archived: { bin: './bin.mjs' } },
  { label: 'equivalent object target paths', name: 'bin-fixture',
    locked: { bin: { cli: 'bin.mjs' } }, archived: { bin: { cli: './bin.mjs' } } },
  { label: 'legacy array shorthand', name: 'bin-fixture',
    locked: { bin: { 'bin.mjs': 'bin.mjs' } }, archived: { bin: ['./bin.mjs'] } },
  { label: 'different command target', name: 'bin-fixture', field: 'bin',
    locked: { bin: { cli: 'bin.mjs' } }, archived: { bin: { cli: 'other.mjs' } } },
  { label: 'different command name', name: 'bin-fixture', field: 'bin',
    locked: { bin: { cli: 'bin.mjs' } }, archived: { bin: { other: 'bin.mjs' } } },
  { label: 'other locked field drift', name: 'bin-fixture', field: 'main',
    locked: { bin: { 'bin-fixture': 'bin.mjs' }, main: 'index.mjs' },
    archived: { bin: './bin.mjs', main: 'other.mjs' } },
];

for (const value of cases) test(`installer compares npm bin semantics: ${value.label}`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ohos-bin-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const original = JSON.stringify({ name: 'profile', dependencies: {} }) + '\n';
  await writeFile(join(dir, 'package.json'), original);
  const manifest = { name: value.name, version: '1.0.0', ...value.locked };
  const archived = { name: value.name, version: '1.0.0', ...value.archived };
  const archiveText = JSON.stringify(archived);
  const archive = gzipSync(Buffer.concat([
    tarFile('package.json', archiveText), tarFile('bin.mjs', 'export const value = 1;\n'),
    tarFile('other.mjs', 'export const value = 2;\n'),
    tarFile('index.mjs', 'export const value = 3;\n'), Buffer.alloc(1024),
  ]));
  const tarball = 'https://tar.example/bin-fixture.tgz';
  const locked = { ...manifest, dist: { tarball,
    integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64') } };
  const requests = [];
  const fetchImpl = async url => {
    requests.push(url);
    if (url === tarball) return new Response(archive);
    assert.equal(url, `https://registry.example/${encodeURIComponent(value.name)}`);
    return new Response(JSON.stringify({ name: value.name, versions: { '1.0.0': locked },
      'dist-tags': { latest: '1.0.0' } }));
  };
  const tx = beginTransaction(dir);
  try {
    const result = await runProfileOperation({ dir }, ['add', `${value.name}@1.0.0`,
      '--registry=https://registry.example'], { fetchImpl, outputBytes: 8192, lookupTimeoutMs: 1000 });
    assert.equal(result.truncated, false);
    assert.equal(requests.length, 2);
    assert.equal(await readFile(result.logPath, 'utf8'), result.output);
    assert.equal(result.exitCode, value.field ? 1 : 0, result.output);
    if (value.field) {
      assert.ok(result.output.includes(`ERR_OHOS_PLUGIN_PACKAGE: ${value.name}: archive manifest differs from locked ${value.field}\n`));
      assert.equal(await readFile(join(dir, 'package.json'), 'utf8'), original);
      assert.deepEqual(await readdir(join(dir, '.plugin-manager/ohos/generations')), []);
      await assert.rejects(readFile(join(dir, '.plugin-manager/ohos/active.json')), { code: 'ENOENT' });
    } else {
      const root = join(dir, '.plugin-manager/ohos/generations');
      const active = JSON.parse(await readFile(join(dir, '.plugin-manager/ohos/active.json')));
      const selected = active.packages[value.name];
      assert.equal(await readFile(join(root, selected, 'package.json'), 'utf8'), archiveText);
      const lock = JSON.parse(await readFile(join(root, selected.split('/')[0], 'lock.json')));
      assert.equal(lock.nodes.length, 1);
      assert.deepEqual(lock.nodes[0].manifest, locked);
      assert.equal(JSON.parse(await readFile(join(dir, 'package.json'))).dependencies[value.name], '1.0.0');
    }
  } finally { tx.finish(false); }
  assert.equal(await readFile(join(dir, 'package.json'), 'utf8'), original);
});
