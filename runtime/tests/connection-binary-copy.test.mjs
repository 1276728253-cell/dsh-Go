// DSH_PREFIX=/path/to/patched-runtime node --test runtime/tests/connection-binary-copy.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
assert(prefix, 'Set DSH_PREFIX or DSH_TEST_PREFIX to a prepared runtime prefix');
const load = name => import(pathToFileURL(join(resolve(prefix), 'node_modules/@deepseek-ai', name, 'lib/index.js')));
const { Context } = await load('cordis');
const { ConnectionAuthentication, HostConnectionService } = await load('dsh-client-connection');
const NativeUint8Array = Uint8Array;

async function fixture(t, result) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const fiber = ctx.plugin(owner => {
    new ConnectionAuthentication(owner);
    new HostConnectionService(owner, []);
  });
  await fiber.await();
  const connection = ctx.get('connection');
  let calls = 0;
  connection.rpc.intercept('/api', endpoint => endpoint === 'fixture/read', async () => {
    calls++;
    return result();
  });
  const shared = connection.createSharedFetchHandler('/api');
  return {
    calls: () => calls,
    fetch: () => shared.fetch(new Request('http://fixture.invalid/api/fixture/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'bytes-fixture', method: 'fixture/read', payload: {} }),
    }), connection.browserPeer),
  };
}

const cases = [
  {
    name: 'ordinary Buffer subarray',
    make: () => Buffer.alloc(1024 * 1024 + 29, 251).subarray(13, 13 + 1024 * 1024),
    copies: 0,
  },
  {
    name: 'ordinary Uint8Array subarray',
    make: () => new NativeUint8Array(262177 + 37).fill(249).subarray(17, 17 + 262177),
    copies: 0,
  },
  {
    name: 'SharedArrayBuffer view',
    make: () => new NativeUint8Array(new SharedArrayBuffer(4099 + 23), 19, 4099),
    copies: 1,
  },
  {
    name: 'cross-realm ArrayBuffer view',
    make: () => runInNewContext('new Uint8Array(new ArrayBuffer(257 + 23), 23, 257)'),
    copies: 1,
  },
];

for (const sample of cases) {
  test(`binary RPC preserves ${sample.name} bytes and snapshot with bounded explicit copying`, async t => {
    const data = sample.make();
    for (let index = 0; index < data.length; index++) data[index] = (index * 31 + 17) & 255;
    const expected = Buffer.from(data);
    const metadata = { data: null, offset: 7, eof: false, bytes: data.length + 7 };
    const f = await fixture(t, () => ({
      ok: true,
      value: metadata,
      attachments: [{ path: ['data'], bytes: data }],
    }));
    let copyCalls = 0, copyBytes = 0;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Uint8Array');
    const observed = new Proxy(NativeUint8Array, {
      construct(target, args, newTarget) {
        if (args.length === 1 && args[0] === data) {
          copyCalls++;
          copyBytes += data.byteLength;
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
    let response;
    try {
      Object.defineProperty(globalThis, 'Uint8Array', { ...descriptor, value: observed });
      response = await f.fetch();
    } finally {
      Object.defineProperty(globalThis, 'Uint8Array', descriptor);
    }
    assert.equal(f.calls(), 1);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^multipart\/form-data;/);
    assert.deepEqual(Buffer.from(data), expected, 'response construction must not modify the source');
    data.fill(0);
    const parts = await response.formData();
    assert.deepEqual([...parts.keys()].sort(), ['bytes-0', 'metadata']);
    assert.deepEqual(JSON.parse(parts.get('metadata')), {
      type: 'server-response',
      rpcId: 'bytes-fixture',
      result: { ok: true, value: metadata },
      attachments: [{ path: ['data'], codec: 'bytes', part: 'bytes-0' }],
    });
    const part = parts.get('bytes-0');
    assert(part instanceof Blob);
    const received = Buffer.from(await part.arrayBuffer());
    assert.equal(part.size, expected.length);
    assert.deepEqual(received, expected, 'Blob must retain the complete original view after its source changes');
    t.diagnostic(JSON.stringify({
      source: sample.name,
      bytes: expected.length,
      byteOffset: data.byteOffset,
      copyCalls,
      copyBytes,
      responseSha256: createHash('sha256').update(received).digest('hex'),
      snapshotPreserved: true,
    }));
    assert.equal(copyCalls, sample.copies);
    assert.equal(copyBytes, sample.copies * expected.length);
  });
}

test('binary framing change preserves ordinary JSON successes and handler failures', async t => {
  let result;
  const f = await fixture(t, () => result);
  for (const next of [
    { ok: true, value: { count: 4 } },
    { ok: false, error: { code: 'fixture/failure', message: 'ordinary failure', details: { operation: 'read' } } },
  ]) {
    result = next;
    const response = await f.fetch();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await response.json(), { type: 'server-response', rpcId: 'bytes-fixture', result: next });
  }
  assert.equal(f.calls(), 2);
});
