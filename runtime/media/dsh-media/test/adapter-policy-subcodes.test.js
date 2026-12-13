import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createMediaClient } from '../src/adapters.js';
import { createHttpTransport } from '../src/http.js';
import { CATALOG } from '../src/config.js';

// Controlled provider responses from Ark's documented error-code contract:
// https://ark.volcengine.com/region:cn-beijing/docs/error-codes
const privateDetail = 'synthetic private moderation detail';
const credential = 'synthetic-media-credential';
const reference = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ6sAAAAASUVORK5CYII=';
const id = 'task-policy-fixture';
const request = profile => ({
  service: { profile, baseUrl: 'https://ark.cn-beijing.volces.com' },
  model: CATALOG.models.find(model => model.profile === profile),
  prompt: 'controlled provider rejection', n: 1,
});

async function fixture(t, responses) {
  const queue = [...responses], calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, path: req.url,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined });
    const response = queue.shift();
    assert.ok(response, 'no retry is expected');
    if (response.drop) { req.socket.destroy(); return; }
    res.writeHead(response.status ?? 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response.body ?? {
      error: { code: response.code, message: privateDetail, type: 'BadRequest' },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const local = createHttpTransport({ allowLoopback: true });
  const client = createMediaClient({ transport: (url, options) => {
    assert.equal(new URL(url).origin, 'https://ark.cn-beijing.volces.com');
    return local(origin + new URL(url).pathname, options);
  } });
  return { client, calls, queue };
}

async function outcome(operation) {
  try { return { value: await operation }; }
  catch (error) {
    assert.equal(error.message.includes(privateDetail), false);
    assert.equal(error.message.includes(credential), false);
    return { code: error.code };
  }
}

test('Ark image creation preserves definite moderation subcode rejections', async t => {
  const codes = [
    'InputTextSensitiveContentDetected.PolicyViolation',
    'InputImageSensitiveContentDetected.PolicyViolation',
    'InputImageSensitiveContentDetected.PrivacyInformation',
    'OutputImageSensitiveContentDetected.PolicyViolation',
    'OutputImageSensitiveContentDetected.DeepFake',
  ];
  const f = await fixture(t, codes.map(code => ({ code })));
  const outcomes = [];
  for (const code of codes) {
    const refs = code.startsWith('InputImage') ? [reference] : [];
    outcomes.push(await outcome(f.client.create(request('ark-image'), refs, credential)));
  }
  assert.equal(f.queue.length, 0);
  assert.deepEqual(f.calls.map(({ method, path }) => ({ method, path })),
    codes.map(() => ({ method: 'POST', path: '/api/v3/images/generations' })));
  assert.deepEqual(outcomes, codes.map(() => ({ code: 'policy' })));
});

test('Ark failed video receipts keep documented moderation subcodes', async t => {
  const codes = [
    'InputTextSensitiveContentDetected.PolicyViolation',
    'InputImageSensitiveContentDetected.PolicyViolation',
    'InputImageSensitiveContentDetected.PrivacyInformation',
    'OutputVideoSensitiveContentDetected.PolicyViolation',
  ];
  const f = await fixture(t, codes.map(code => ({ status: 200,
    body: { id, status: 'failed', error: { code, message: privateDetail } },
  })));
  const outcomes = [];
  for (const _code of codes) outcomes.push(await outcome(f.client.query(request('ark-video'), id, credential)));
  assert.equal(f.queue.length, 0);
  assert.deepEqual(f.calls.map(({ method, path }) => ({ method, path })),
    codes.map(() => ({ method: 'GET', path: '/api/v3/contents/generations/tasks/' + id })));
  assert.deepEqual(outcomes, codes.map(() => ({ code: 'policy' })));
});

test('unknown creation failures stay uncertain and HTTP authorization keeps priority', async t => {
  const known = 'InputTextSensitiveContentDetected.PolicyViolation';
  const controls = [
    { code: 'InvalidParameter', expected: 'submission_unknown' },
    { code: 'InputTextSensitiveContentDetected.UnknownFixture', expected: 'submission_unknown' },
    { drop: true, expected: 'submission_unknown' },
    { status: 401, code: known, expected: 'authentication' },
    { status: 403, code: known, expected: 'authentication' },
    { status: 429, code: known, expected: 'rate_limit' },
  ];
  const f = await fixture(t, controls), outcomes = [];
  for (const _control of controls) outcomes.push(await outcome(f.client.create(request('ark-image'), [], credential)));
  assert.equal(f.queue.length, 0);
  assert.equal(f.calls.length, controls.length);
  assert.ok(f.calls.every(call => call.method === 'POST' && call.path === '/api/v3/images/generations'));
  assert.deepEqual(outcomes, controls.map(({ expected }) => ({ code: expected })));
});
