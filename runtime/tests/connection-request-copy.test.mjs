// DSH_PREFIX=/path/to/patched-runtime node --test runtime/tests/connection-request-copy.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
assert(prefix, 'Set DSH_PREFIX or DSH_TEST_PREFIX to a prepared runtime prefix');
const load = name => import(pathToFileURL(join(resolve(prefix), 'node_modules/@deepseek-ai', name, 'lib/index.js')));
const { Context } = await load('cordis');
const connectionPlugin = await load('dsh-client-connection');

class ResponseSink extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  chunks = [];
  writeHead(status, headers) { this.status = status; this.headers = headers; }
  write(chunk) { this.chunks.push(Buffer.from(chunk)); return true; }
  end() { this.writableEnded = true; }
}

async function fixture(t, fetch) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const routes = new Map();
  await ctx.plugin(owner => owner.provide('webServer', {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  })).await();
  await ctx.plugin(connectionPlugin).await();
  const connection = ctx.get('connection');
  assert(connection);
  connection.fetch.register({ path: '/api/fixture/buffered', methods: ['POST'], requestBody: 'buffered', fetch });
  const route = routes.get('/api');
  assert(route, 'the complete connection plugin must register its HTTP bridge');
  return (request, response) => route.handler(request, response, connection.browserPeer);
}

function view(size, offset, seed) {
  const result = Buffer.alloc(size + offset + 11, 247).subarray(offset, offset + size);
  for (let i = 0; i < result.length; i++) result[i] = (i * 31 + seed) & 255;
  return result;
}

const cases = [
  { name: 'one small JSON chunk', chunks: () => [Buffer.from(JSON.stringify({ text: '普通请求，保持字符与字节 🙂', count: 7 }))], copies: 0 },
  { name: 'one offset binary chunk', chunks: () => [view(65521, 19, 23)], copies: 0 },
  { name: 'three offset chunks', chunks: () => [view(17, 7, 1), view(8191, 23, 7), view(5, 3, 11)], copies: 1 },
  { name: 'empty request', chunks: () => [], copies: 0 },
];

for (const sample of cases) {
  test(`buffered HTTP preserves ${sample.name} with bounded intermediate copies`, async t => {
    const chunks = sample.chunks();
    const expected = Buffer.concat(chunks);
    const originals = chunks.map(chunk => Buffer.from(chunk));
    let calls = 0, bodyWasNull, received;
    const invoke = await fixture(t, async request => {
      calls++;
      assert.equal(request.method, 'POST');
      assert.equal(new URL(request.url).pathname, '/api/fixture/buffered');
      assert.equal(request.headers.get('x-fixture'), 'preserved');
      assert.equal(request.signal.aborted, false);
      bodyWasNull = request.body === null;
      chunks.forEach((chunk, i) => assert.deepEqual(chunk, originals[i], 'bridge construction must not alter the input'));
      // The Request owns its snapshot before the handler reads its body.
      chunks.forEach(chunk => chunk.fill(0));
      received = Buffer.from(await request.arrayBuffer());
      return new Response('accepted', { status: 201, headers: { 'x-fixture-result': 'preserved' } });
    });
    let destroyed = false;
    const incoming = {
      method: 'POST', url: '/api/fixture/buffered', readableEnded: true,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(expected.length), 'x-fixture': 'preserved' },
      async *[Symbol.asyncIterator]() { yield* chunks; },
      destroy() { destroyed = true; },
    };
    const response = new ResponseSink();
    const concat = Buffer.concat;
    let copyCalls = 0, copyBytes = 0;
    try {
      Buffer.concat = function (list, ...args) {
        if (chunks.length > 0 && list.length === chunks.length && list.every((chunk, i) => chunk === chunks[i])) {
          copyCalls++;
          copyBytes += list.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        }
        return Reflect.apply(concat, this, [list, ...args]);
      };
      await invoke(incoming, response);
    } finally {
      Buffer.concat = concat;
    }
    assert.equal(calls, 1);
    assert.equal(destroyed, false);
    assert.equal(bodyWasNull, chunks.length === 0);
    assert.deepEqual(received, expected, 'Request must retain exact original view bytes after source mutation');
    assert.equal(response.status, 201);
    assert.equal(response.headers['x-fixture-result'], 'preserved');
    assert.equal(Buffer.concat(response.chunks).toString(), 'accepted');
    assert.equal(response.writableEnded, true);
    t.diagnostic(JSON.stringify({ name: sample.name, chunks: chunks.length, bytes: expected.length, copyCalls, copyBytes,
      bodySha256: createHash('sha256').update(received).digest('hex'), snapshotPreserved: true }));
    assert.equal(copyCalls, sample.copies);
    assert.equal(copyBytes, sample.copies * expected.length);
  });
}
