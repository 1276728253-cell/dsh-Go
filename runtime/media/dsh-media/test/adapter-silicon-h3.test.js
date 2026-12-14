import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { Config, CATALOG, runtimeSnapshot } from '../src/config.js';
import { selectedRequest } from '../src/index.js';
import { createDescriptor, createMediaClient } from '../src/adapters.js';
import { createHttpTransport } from '../src/http.js';

const H3 = 'MiniMaxAI/MiniMax-H3';
const T2V = 'Wan-AI/Wan2.2-T2V-A14B';
const I2V = 'Wan-AI/Wan2.2-I2V-A14B';
const prompt = '随风摆动的树';
const reference = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ6sAAAAASUVORK5CYII=';
const service = models => ({ id: 'silicon', enabled: true, provider: 'siliconflow',
  profile: 'silicon-video', baseUrl: 'https://api.siliconflow.cn', models,
  keyRef: 'DSH_MEDIA_SLOT_1_API_KEY' });
const select = (config, args = {}) => {
  const snapshot = runtimeSnapshot(config);
  return selectedRequest({ prompt, ...args }, snapshot, snapshot.services, 'generate_video').request;
};

test('saved Wan settings preserve their model identities and legacy descriptors', () => {
  // JSON.stringify(model) at fixed04: resume_media compares the full saved
  // request, so changing even a label or source reference breaks its identity.
  for (const [id, digest] of [
    [T2V, '2dd9b45ac3f07f5edea988791550d56447b012ad53c6cc7f9aa2a2646420b63c'],
    [I2V, 'a66ca27ddb1d9e2e3e2e06b84307a9cd53f300e65d2ac182df4d49dbd7e3f342'],
  ]) {
    const config = Config({ services: [service(id)],
      defaults: { videoServiceId: 'silicon', videoModelId: id } });
    const args = id === I2V ? { refs: [resolve('first-frame.png')] } : {};
    const request = select(config, args);
    assert.equal(request.model.id, id);
    assert.equal(createHash('sha256').update(JSON.stringify(request.model)).digest('hex'), digest);
    const restored = Config({ services: config.services.get(), defaults: config.defaults.get() });
    assert.equal(JSON.stringify(select(restored, args)), JSON.stringify(request));
    assert.deepEqual(createDescriptor(request, id === I2V ? [reference] : []), {
      method: 'POST', path: '/v1/video/submit', headers: {},
      body: { model: id, prompt, image_size: '1280x720', ...(id === I2V ? { image: reference } : {}) },
    });
  }
});

test('new preset and an explicit model change submit H3 text-to-video fields over HTTP', async t => {
  const preset = CATALOG.presets.find(row => row.id === 'siliconflow-video');
  assert.deepEqual(preset.models, [H3]);
  const fresh = Config({ services: [{ id: 'silicon', enabled: true,
    label: preset.label, provider: preset.provider, profile: preset.profile,
    baseUrl: preset.baseUrl, responseFormat: preset.responseFormat,
    models: preset.models.join(', '), keyRef: 'DSH_MEDIA_SLOT_1_API_KEY' }] });
  const first = select(fresh);
  assert.equal(first.model.id, H3);
  assert.equal(first.model.maxRefs, 0);

  // Merely enabling H3 does not rewrite an existing default. Selecting it is
  // an explicit settings change; no request is silently moved to another model.
  const expanded = service(T2V + ', ' + H3);
  const unchanged = Config({ services: [expanded],
    defaults: { videoServiceId: 'silicon', videoModelId: T2V } });
  assert.equal(select(unchanged).model.id, T2V);
  const changed = Config({ services: [expanded],
    defaults: { videoServiceId: 'silicon', videoModelId: H3 } });
  const second = select(changed, { seconds: 15, resolution: '480p', aspect: '21:9' });
  assert.equal(second.model.id, H3);
  assert.throws(() => select(changed, { refs: [resolve('first-frame.png')] }), { code: 'invalid_request' });

  const wires = [], receipts = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    wires.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    // CONTROLLED_PROVIDER_RESPONSE: local documented-shape acknowledgement,
    // not an observation of a live provider or a charged generation.
    const receipt = { requestId: 's132-local-' + wires.length };
    receipts.push(receipt);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(receipt));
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
    assert.equal(url, 'https://api.siliconflow.cn/v1/video/submit');
    return local(origin + new URL(url).pathname, options);
  } });
  const results = [];
  for (const request of [first, second]) {
    results.push(await client.create(request, [], 'synthetic-local-s132'));
  }
  assert.deepEqual(results, [{ taskId: 's132-local-1' }, { taskId: 's132-local-2' }]);
  assert.deepEqual(wires, [
    { method: 'POST', path: '/v1/video/submit',
      body: { model: H3, prompt, duration: 5, resolution: '768p', ratio: '16:9' } },
    { method: 'POST', path: '/v1/video/submit',
      body: { model: H3, prompt, duration: 15, resolution: '480p', ratio: '21:9' } },
  ]);
  t.diagnostic(JSON.stringify({ kind: 'CONTROLLED_PROVIDER_RESPONSE', wires, receipts }));
});
