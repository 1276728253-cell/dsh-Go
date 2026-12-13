import assert from 'node:assert/strict';
import { appendFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
const options = { skip: !prefix && '请设置 DSH_PREFIX 指向已准备的引擎' };
const names = ['dsh-client-modules', 'dsh-client-ui-react', 'dsh-client-ui-conversation', 'dsh-client-ui-chat'];

async function fixture(t) {
  const packages = join(resolve(prefix), 'node_modules/@deepseek-ai');
  const load = name => import(pathToFileURL(join(packages, name, 'lib/index.js')));
  const [{ Context }, { ClientModuleRegistry, bootInjections }] = await Promise.all([
    load('cordis'), load('dsh-client-modules'),
  ]);
  const root = await mkdtemp(join(tmpdir(), 'client-chunk-rebuild-'));
  const ctx = new Context();
  t.after(async () => {
    try { await ctx.fiber.dispose(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const entries = [];
  for (const name of names) {
    const dir = join(root, name);
    await cp(join(packages, name), dir, { recursive: true });
    entries.push({ options: { name: pathToFileURL(join(dir, 'lib/client.js')).href }, fiber: { ctx },
      parent: { tree: { ctx: { baseUrl: pathToFileURL(root + '/').href } } } });
  }
  ctx.provide('loader', { entries: () => entries });
  await ctx.plugin(ClientModuleRegistry).await();
  return { root, registry: ctx.clientModules, bootInjections };
}

test('真实 ui-react 分块在重建时复用一次目录匹配并保持响应', options, async t => {
  const { root, registry, bootInjections } = await fixture(t);
  const graph = registry.graph();
  const sandbox = { console, URL, setTimeout, clearTimeout, queueMicrotask, AbortController, AbortSignal };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  const chunks = new Set();
  // Keep the shipped loader and Registry; only its documented transport runs in Node.
  const loadBundle = async reference => {
    const url = new URL(reference, 'https://client.example/');
    const response = await registry.fetchBundle(new Request(url));
    assert.equal(response.status, 200, url.href);
    if (url.pathname.startsWith('/plugins/@deepseek-ai/dsh-client-ui-react/client.')) {
      chunks.add(url.pathname + url.search);
    }
    vm.runInContext(await response.text(), context, { filename: url.href, timeout: 5000 });
  };
  for (const injection of bootInjections(graph)) {
    if (injection.kind === 'script' && injection.text !== undefined) {
      vm.runInContext(injection.text, context, { timeout: 5000 });
    } else if (injection.kind === 'script-src') await loadBundle(injection.src);
  }
  sandbox.__bootJSON = JSON.stringify(graph);
  sandbox.__transport = loadBundle;
  const modules = vm.runInContext(
    'window.__ModuleLoader__.create({boot:JSON.parse(__bootJSON),staticModules:[],loadBundle:__transport})',
    context, { timeout: 5000 },
  );
  assert.equal(typeof (await modules.import('@deepseek-ai/dsh-client-ui-react')).apply, 'function');
  assert.equal(chunks.size, 6, 'five shipped ui-react dependencies plus the shared runtime chunk');
  const chunkOrder = () => [...registry.responses.keys()].filter(key => chunks.has(key));
  const order = chunkOrder();
  const responses = new Map([...chunks].map(key => [key, registry.responses.get(key)]));
  const snapshot = async () => Promise.all([...chunks].map(async key => {
    const response = await registry.fetchBundle(new Request(new URL(key, 'https://client.example/')));
    return { key, status: response.status, headers: [...response.headers], body: Buffer.from(await response.arrayBuffer()) };
  }));
  const before = await snapshot();
  const values = registry.table.values;
  let visits = 0;
  registry.table.values = function* () {
    for (const value of values.call(this)) { visits++; yield value; }
  };
  try {
    await appendFile(join(root, 'dsh-client-ui-chat/lib/client.js'), '\n// unrelated rebuild control\n');
    registry.rebuilt('@deepseek-ai/dsh-client-ui-chat');
  } finally { registry.table.values = values; }
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(chunkOrder(), order, 'retained chunks keep their order within this Registry');
  for (const [key, response] of responses) assert.equal(registry.responses.get(key), response);
  assert.deepEqual(registry.graph().entries.map(row => row.id), graph.entries.map(row => row.id));
  t.diagnostic(JSON.stringify({ rows: registry.table.size, actualChunks: chunks.size, tableValueVisits: visits }));
  assert.ok(visits <= 3 * registry.table.size, 'two composition passes plus at most one table scan for this chunk directory');
});

function row(template, id, rev) {
  return { ...template, entry: { ...template.entry, id, rev } };
}
function chunk(id, name, rev) { return `/plugins/${id}/${name}?rev=${rev}`; }
function seed(registry, keys) {
  const responses = new Map(keys.map(key => [key, { body: () => Buffer.from(key), contentType: 'text/javascript' }]));
  registry.responses = responses;
  return responses;
}
function retained(registry, keys) { return keys.filter(key => registry.responses.has(key)); }

// Small synthetic rows below preserve the old matcher semantics; they are not production input claims.
test('同 ID 行仍以第一项为准且逐 URL 检查文件名和版本', options, async t => {
  const { registry } = await fixture(t);
  const template = registry.table.values().next().value;
  const id = '@control/shared';
  registry.table.clear();
  registry.table.set(id, row(template, id, 'first'));
  registry.table.set('second-row', row(template, id, 'second'));
  const keys = [chunk(id, 'client.node.js', 'first'), chunk(id, 'client.a.js', 'second'),
    chunk(id, 'client.a.js', 'first'), chunk(id, 'client.b.js.map', 'first')];
  const original = seed(registry, keys);
  registry.compose();
  assert.deepEqual(retained(registry, keys), keys.slice(2));
  for (const key of keys.slice(2)) assert.equal(registry.responses.get(key), original.get(key));
});

test('短前缀在前时不越过首项而选择后面的长前缀', options, async t => {
  const { registry } = await fixture(t);
  const template = registry.table.values().next().value;
  const short = row(template, '@control/pkg', 'short');
  const long = row(template, '@control/pkg/nested', 'long');
  const keys = [chunk(long.entry.id, 'client.a.js', 'long'), chunk(long.entry.id, 'client.b.js', 'long')];
  registry.table.clear();
  registry.table.set(short.entry.id, short);
  registry.table.set(long.entry.id, long);
  seed(registry, keys);
  registry.compose();
  assert.deepEqual(retained(registry, keys), []);
  registry.table.delete(short.entry.id);
  registry.table.set(short.entry.id, short);
  seed(registry, keys);
  registry.compose();
  assert.deepEqual(retained(registry, keys), keys);
});

test('新一次组合可见同一 table 的行替换删除与重新加入', options, async t => {
  const { registry } = await fixture(t);
  const template = registry.table.values().next().value;
  const id = '@control/visible';
  const keys = rev => ['client.a.js', 'client.b.js'].map(name => chunk(id, name, rev));
  registry.table.clear();
  registry.table.set(id, row(template, id, 'one'));
  seed(registry, keys('one'));
  registry.compose();
  assert.deepEqual(retained(registry, keys('one')), keys('one'));
  registry.table.set(id, row(template, id, 'two'));
  seed(registry, [...keys('one'), ...keys('two')]);
  registry.compose();
  assert.deepEqual(retained(registry, [...keys('one'), ...keys('two')]), keys('two'));
  registry.table.delete(id);
  registry.compose();
  assert.deepEqual(retained(registry, keys('two')), []);
  registry.table.set(id, row(template, id, 'three'));
  seed(registry, keys('three'));
  registry.compose();
  assert.deepEqual(retained(registry, keys('three')), keys('three'));
});
