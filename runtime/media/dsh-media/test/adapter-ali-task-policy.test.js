import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createMediaClient } from '../src/adapters.js';
import { createHttpTransport } from '../src/http.js';
import { CATALOG } from '../src/config.js';

// CONTROLLED_PROVIDER_RESPONSE: the loopback server implements documented provider receipts.
// The task API places failed-task errors inside output, not the query envelope.
// https://help.aliyun.com/zh/model-studio/manage-asynchronous-tasks
const id = '86ecf553-d340-4e21-af6e-a0c6a421c010';
const detail = 'synthetic private task failure detail';
const request = {
  service: { profile: 'ali-video', baseUrl: 'https://dashscope.aliyuncs.com' },
  model: CATALOG.models.find(model => model.id === 'wan2.7-t2v-2026-06-12'),
  prompt: 'controlled provider task failure', n: 1,
};
const failed = code => ({ output: { task_id: id, task_status: 'FAILED', code, message: detail } });

async function fixture(t, responses) {
  const queue = [...responses], calls = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* Consume the actual HTTP request. */ }
    calls.push({ method: req.method, path: req.url });
    const response = queue.shift();
    assert.ok(response, 'no extra provider request is expected');
    res.writeHead(response.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response.body));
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
    assert.equal(new URL(url).origin, 'https://dashscope.aliyuncs.com');
    return local(origin + new URL(url).pathname, options);
  } });
  async function query() {
    try { return { value: await client.query(request, id, 'synthetic-media-credential') }; }
    catch (error) {
      assert.equal(error.message.includes(detail), false);
      return { code: error.code };
    }
  }
  return { query, calls, queue };
}

test('Ali matching failed task retains its nested moderation error', async t => {
  const f = await fixture(t, [{ body: failed('DataInspectionFailed') }]);
  const outcome = await f.query();
  assert.equal(f.queue.length, 0);
  assert.deepEqual(f.calls, [{ method: 'GET', path: '/api/v1/tasks/' + id }]);
  assert.deepEqual(outcome, { code: 'policy' });
});

test('Ali task failure classification preserves identity, state and HTTP errors', async t => {
  const controls = [
    { body: failed('InternalError'), expected: { value: { taskId: id, state: 'failed' } } },
    { body: { output: { ...failed('DataInspectionFailed').output, task_id: 'other-task' } }, expected: { code: 'response' } },
    { body: { output: { task_id: id, task_status: 'CANCELED' } }, expected: { value: { taskId: id, state: 'cancelled' } } },
    { body: { output: { task_id: id, task_status: 'UNKNOWN' } }, expected: { value: { taskId: id, state: 'unknown' } } },
    { status: 401, body: failed('DataInspectionFailed'), expected: { code: 'authentication' } },
  ];
  const f = await fixture(t, controls), outcomes = [];
  for (const _control of controls) outcomes.push(await f.query());
  assert.equal(f.queue.length, 0);
  assert.deepEqual(f.calls, controls.map(() => ({ method: 'GET', path: '/api/v1/tasks/' + id })));
  assert.deepEqual(outcomes, controls.map(({ expected }) => expected));
});
