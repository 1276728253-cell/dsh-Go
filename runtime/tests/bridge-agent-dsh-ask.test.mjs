// ask_dsh: an agent the hub runs reaches DSH through the lent stdio MCP server.
// A scripted session controller stands in for DSH.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { askDsh, createDshAsk } from '../bridge/dsh-go-bridge/lib/agents/dsh-ask.js';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';

const reply = text => ({ type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'thinking', text: 'hmm' }, { type: 'text', text }] } } } });

function controller(waits, ends = []) {
  const calls = [];
  let cursor = 4;
  return {
    calls,
    async events() { return { records: ends.filter(event => event.seq <= cursor).map(event => ({ type: 'event', event })) }; },
    async create(request) { calls.push(['create', request]); return { sessionId: `s${calls.filter(call => call[0] === 'create').length}` }; },
    async state() { return { cursor, active: true, running: false, queue: [], pendingInput: [] }; },
    async prompt(request) { calls.push(['prompt', request.sessionId, request.content[0].text]); return { accepted: true }; },
    async wait(request) { calls.push(['wait', request.afterSeq]); const result = waits.shift(); cursor = result.state.cursor; return result; },
    async cancel(request) { calls.push(['cancel', request.sessionId]); },
  };
}

function completedController(texts) {
  const cursors = texts.map((_, index) => 8 + index * 4);
  return controller(texts.map((text, index) => ({ reason: 'idle', state: { cursor: cursors[index] }, output: { records: [reply(text)] } })),
    cursors.map(seq => ({ type: 'turn/end', seq, data: { reason: { kind: 'completed' } } })));
}

test('askDsh runs one turn in a new session and returns the final reply', async () => {
  const dsh = controller([
    { reason: 'timeout', state: { cursor: 4 }, output: { records: [] } },
    { reason: 'idle', state: { cursor: 5 }, output: { records: [] } }, // queued, no turn yet
    { reason: 'idle', state: { cursor: 9 }, output: { records: [reply('42'), reply('earlier')] } },
  ], [2, 8].map(seq => ({ type: 'turn/end', seq, data: { reason: { kind: 'completed' } } })));
  const answer = await askDsh(dsh, { prompt: 'six times seven?', cwd: '/w' }, new AbortController().signal);
  assert.deepEqual(answer, { sessionId: 's1', reason: 'idle', text: '42' });
  assert.deepEqual(dsh.calls, [['create', { cwd: '/w' }], ['prompt', 's1', 'six times seven?'], ['wait', 4], ['wait', 4], ['wait', 4]]);
});

test('a turn that ends in an error is reported as failed with its message', async () => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 8 }, output: { records: [] } }],
    [{ type: 'turn/end', seq: 7, data: { reason: { kind: 'error', error: { message: 'no model' } } } }]);
  assert.deepEqual(await askDsh(dsh, { prompt: 'hi', cwd: '/w' }, new AbortController().signal),
    { sessionId: 's1', reason: 'failed', text: 'no model' });
});

test('a committed partial reply does not hide a later turn error', async () => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 8 }, output: { records: [reply('partial answer')] } }],
    [{ type: 'turn/end', seq: 7, data: { reason: { kind: 'error', error: { message: 'tool failed after partial response' } } } }]);
  assert.deepEqual(await askDsh(dsh, { prompt: 'finish the task', cwd: '/w' }, new AbortController().signal),
    { sessionId: 's1', reason: 'failed', text: 'tool failed after partial response' });
});

test('a completed turn keeps its committed reply', async () => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 8 }, output: { records: [reply('finished answer')] } }],
    [{ type: 'turn/end', seq: 7, data: { reason: { kind: 'completed' } } }]);
  assert.deepEqual(await askDsh(dsh, { prompt: 'finish the task', cwd: '/w' }, new AbortController().signal),
    { sessionId: 's1', reason: 'idle', text: 'finished answer' });
});

test('an empty prompt only waits on the named session', async () => {
  const waiting = controller([{ reason: 'input-required', state: { cursor: 5 }, output: { records: [] } }]);
  assert.deepEqual(await askDsh(waiting, { prompt: '', sessionId: 's7' }, new AbortController().signal),
    { sessionId: 's7', reason: 'input-required', text: '' });
  assert.deepEqual(waiting.calls, [['wait', 4]]);
});

for (const timing of ['pending', 'already claimed', 'claimed before removal', 'accepted before prompt abort', 'accepted before prompt response failure']) {
  test(`an interrupted ask with its input ${timing} preserves other work`, async () => {
    const entered = Promise.withResolvers(), abort = new AbortController();
    const failure = new Error(timing === 'accepted before prompt response failure' ? 'prompt receipt unavailable' : 'caller cancelled');
    const content = [{ type: 'text', text: 'same text' }];
    const queue = [{ id: 'other-before', rpcId: 'other-request-before', placement: 'queued', content }];
    let promptCalls = 0, activeTurn = 'other-turn';
    const waitForAbort = signal => {
      const waiting = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      entered.resolve();
      return waiting;
    };
    const dsh = {
      async state(_request, signal) {
        signal.throwIfAborted();
        // Other work can arrive between the initial snapshot and our prompt.
        return { cursor: 4, active: true, running: promptCalls > 0, pendingInput: [], queue: promptCalls ? structuredClone(queue) : [] };
      },
      async prompt(request, signal) {
        promptCalls++;
        queue.push({ id: 'own-item', rpcId: request.requestId, placement: 'queued', content: request.content });
        queue.push({ id: 'other-after', rpcId: 'other-request-after', placement: 'queued', content });
        if (timing === 'accepted before prompt abort') return waitForAbort(signal);
        if (timing === 'accepted before prompt response failure') { entered.resolve(); throw failure; }
        return { accepted: true };
      },
      async wait(_request, signal) {
        if (timing === 'already claimed') queue.splice(1, 1);
        return waitForAbort(signal);
      },
      async updateQueue(request) {
        assert.equal(request.sessionId, 's1');
        assert.deepEqual(request.action, { kind: 'remove' });
        if (timing === 'claimed before removal') queue.splice(1, 1);
        const index = queue.findIndex(row => row.id === request.itemId);
        if (index < 0) throw Object.assign(new Error('queued item is no longer pending'), { code: 'session/queue-item-not-found' });
        queue.splice(index, 1);
        return { accepted: true };
      },
      cancel() { activeTurn = null; return { accepted: true }; },
    };
    const asking = askDsh(dsh, { prompt: 'same text', sessionId: 's1' }, abort.signal);
    const rejected = assert.rejects(asking, error => error === failure);
    await entered.promise;
    if (timing !== 'accepted before prompt response failure') abort.abort(failure);
    await rejected;
    assert.deepEqual(queue.map(row => row.id), ['other-before', 'other-after']);
    assert.equal(activeTurn, 'other-turn');
    assert.equal(promptCalls, 1);
  });
}

test('an abort before prompt dispatch does not clean up another input', async () => {
  const abort = new AbortController(), failure = new Error('cancelled before dispatch');
  let reads = 0, prompts = 0, removals = 0, cancels = 0;
  const dsh = {
    async state() { reads++; abort.abort(failure); return { cursor: 4 }; },
    async prompt() { prompts++; return { accepted: true }; },
    async wait(_request, signal) { signal.throwIfAborted(); },
    async updateQueue() { removals++; return { accepted: true }; },
    cancel() { cancels++; return { accepted: true }; },
  };
  await assert.rejects(askDsh(dsh, { prompt: 'never dispatched', sessionId: 's1' }, abort.signal), error => error === failure);
  assert.deepEqual({ reads, prompts, removals, cancels }, { reads: 1, prompts: 0, removals: 0, cancels: 0 });
});

test('the lent MCP server answers ask_dsh through the loopback endpoint, which wants its token', async t => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 6 }, output: { records: [reply('done')] } }],
    [{ type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } }]);
  const ask = createDshAsk(() => dsh);
  t.after(() => ask.close());
  const entry = await ask.server('/project', { key: 'acp:agy/one', signal: new AbortController().signal });
  assert.equal(entry.name, 'dsh');
  assert.equal(entry.env.DSH_ASK_CWD, '/project');
  assert.equal((await fetch(entry.env.DSH_ASK_URL, { method: 'POST', body: '{}' })).status, 404);

  const child = spawn(entry.command, entry.args, { env: { ...process.env, ...entry.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const replies = new Map();
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); replies.get(m.id)?.(m); });
  const call = (id, method, params) => new Promise(resolve => {
    replies.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  assert.equal((await call(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })).result.serverInfo.name, 'dsh');
  assert.deepEqual((await call(2, 'tools/list', {})).result.tools.map(tool => tool.name), ['ask_dsh']);
  const result = (await call(3, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'finish it' } })).result;
  assert.equal(result.content[0].text, 'done\n\n(DSH session_id: s1)');
  assert.deepEqual(dsh.calls[0], ['create', { cwd: '/project' }]);
  assert.equal((await call(4, 'server/discover', {})).error.code, -32601);
});

async function localAsk(entry, prompt, sessionId) {
  const response = await fetch(entry.env.DSH_ASK_URL, {
    method: 'POST', headers: { authorization: `Bearer ${entry.env.DSH_ASK_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt, sessionId, cwd: entry.env.DSH_ASK_CWD, contextId: entry.env.DSH_ASK_CONTEXT }),
  });
  return { status: response.status, body: await response.json() };
}

test('DSH defaults follow the hub key across MCP processes and explicit sessions', async t => {
  const dsh = completedController(Array(6).fill('done'));
  const ask = createDshAsk(() => dsh);
  t.after(() => ask.close());
  const scope = new AbortController();
  const first = await ask.server('/a', { key: 'acp:agy/a', signal: scope.signal });
  assert.equal((await localAsk(first, 'one')).body.sessionId, 's1');
  assert.equal((await localAsk(first, 'two')).body.sessionId, 's1');
  assert.equal((await localAsk(first, 'explicit', 'chosen')).body.sessionId, 'chosen');
  assert.equal((await localAsk(first, 'continue')).body.sessionId, 'chosen');
  scope.abort();
  const resumed = await ask.server('/a', { key: 'acp:agy/a', signal: new AbortController().signal });
  assert.equal((await localAsk(resumed, 'after resume')).body.sessionId, 'chosen');
  const other = await ask.server('/b', { key: 'acp:agy/b', signal: new AbortController().signal });
  assert.equal((await localAsk(other, 'other agent')).body.sessionId, 's2');
  assert.deepEqual(dsh.calls.filter(call => call[0] === 'create'), [['create', { cwd: '/a' }], ['create', { cwd: '/b' }]]);
  assert.deepEqual(dsh.calls.filter(call => call[0] === 'prompt').map(call => call[1]), ['s1', 's1', 'chosen', 'chosen', 'chosen', 's2']);
});

test('an MCP context cannot ask before binding or after its agent session ends', async t => {
  const dsh = completedController(['done']);
  const ask = createDshAsk(() => dsh);
  t.after(() => ask.close());
  const scope = new AbortController();
  const context = { key: undefined, signal: scope.signal };
  const entry = await ask.server('/a', context);
  assert.equal((await localAsk(entry, 'too early')).status, 503);
  assert.deepEqual(dsh.calls, []);
  context.key = 'acp:agy/a';
  assert.equal((await localAsk(entry, 'now')).status, 200);
  scope.abort();
  assert.equal((await localAsk(entry, 'too late')).status, 410);
  assert.equal(dsh.calls.filter(call => call[0] === 'prompt').length, 1);
});

test('overlapping default asks share one DSH session and wait in order', async t => {
  const dsh = completedController(['reply 1', 'reply 2']);
  const wait = dsh.wait;
  let active = 0, peak = 0;
  dsh.wait = async request => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active -= 1;
    return wait(request);
  };
  const ask = createDshAsk(() => dsh);
  t.after(() => ask.close());
  const entry = await ask.server('/a', { key: 'acp:agy/a', signal: new AbortController().signal });
  const answers = await Promise.all([localAsk(entry, 'one'), localAsk(entry, 'two')]);
  assert.deepEqual(answers.map(answer => answer.body.sessionId), ['s1', 's1']);
  assert.deepEqual(answers.map(answer => answer.body.text), ['reply 1', 'reply 2']);
  assert.equal(dsh.calls.filter(call => call[0] === 'create').length, 1);
  assert.equal(peak, 1);
});

test('pending approval permits waiting but does not queue another prompt', async t => {
  const dsh = controller(Array.from({ length: 2 }, () => ({ reason: 'input-required', state: { cursor: 7 }, output: { records: [] } })));
  const ask = createDshAsk(() => dsh);
  t.after(() => ask.close());
  const entry = await ask.server('/a', { key: 'acp:agy/a', signal: new AbortController().signal });
  assert.equal((await localAsk(entry, 'first task')).body.reason, 'input-required');
  dsh.state = async () => ({ cursor: 7, active: true, running: true, queue: [], pendingInput: ['approval'] });
  assert.equal((await localAsk(entry, '')).body.reason, 'input-required');
  assert.equal((await localAsk(entry, 'another task')).body.error.code, 'dsh-session-busy');
  assert.equal(dsh.calls.filter(call => call[0] === 'prompt').length, 1);
  assert.equal(dsh.calls.filter(call => call[0] === 'create').length, 1);
});

test('the hub binds actual keys and retires MCP contexts on failure and close', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ask-context-'));
  const contexts = [];
  let fail = false;
  const backend = {
    id: 'codex', descriptor: { label: 'Codex' },
    async open() {
      assert.equal(contexts.at(-1)?.key, undefined);
      if (fail) throw new Error('open failed');
      return { ref: { backendId: 'codex', sessionId: 'actual' }, cwd: '/a', status: 'idle', capabilities: {},
        async history() { return []; }, subscribe() { return () => {}; }, async dispose() {} };
    },
  };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({ claudeBackend: { id: 'claude' }, codexBackend: backend, ACP_PRESETS: [] }),
    mcpServers: async (_cwd, context) => { contexts.push(context); return []; } });
  t.after(async () => { await hub.dispose(); rmSync(root, { recursive: true, force: true }); });
  const key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/a' } });
  assert.equal(contexts[0]?.key, key);
  assert.equal(contexts[0].signal.aborted, false);
  await hub.close(key);
  assert.equal(contexts[0].signal.aborted, true);
  fail = true;
  await assert.rejects(hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 'requested' } }), /open failed/);
  assert.equal(contexts[1].signal.aborted, true);
  fail = false;
  await hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 'actual' } });
  assert.equal(contexts[2].key, key);
  await hub.dispose();
  assert.equal(contexts[2].signal.aborted, true);
});

for (const stage of ['mcp', 'history']) test(`dispose while ${stage} is pending never activates an MCP context`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ask-opening-'));
  let entered, release, context, opened = 0, disposed = 0;
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const backend = { id: 'codex', async open() {
    opened += 1;
    return { ref: { backendId: 'codex', sessionId: 'opening' }, cwd: '/a', status: 'idle', capabilities: {},
      subscribe() { return () => {}; }, async dispose() { disposed += 1; },
      async history() { if (stage === 'history') { entered(); await gate; } return []; } };
  } };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({ claudeBackend: { id: 'claude' }, codexBackend: backend, ACP_PRESETS: [] }),
    mcpServers: async (_cwd, value) => {
      context = value;
      if (stage === 'mcp') { entered(); await gate; context.signal.throwIfAborted(); }
      return [];
    } });
  t.after(async () => { release(); await hub.dispose(); rmSync(root, { recursive: true, force: true }); });
  const opening = hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/a' } }).then(value => ({ value }), error => ({ error }));
  await ready;
  assert.equal(context.key, undefined);
  const closing = hub.dispose();
  assert.equal(context.signal.aborted, true);
  release();
  assert.equal((await opening).error?.code, 'disposed');
  await closing;
  assert.equal(context.key, undefined);
  assert.equal(opened, stage === 'mcp' ? 0 : 1);
  assert.equal(disposed, opened);
});

test('different agents cannot overlap calls into the same explicit DSH session', async t => {
  const dsh = completedController(['done']);
  const wait = dsh.wait;
  let entered, finish;
  const ready = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  dsh.wait = async request => { entered(); await gate; return wait(request); };
  const ask = createDshAsk(() => dsh);
  t.after(async () => { finish(); await ask.close(); });
  const first = await ask.server('/a', { key: 'acp:agy/a', signal: new AbortController().signal });
  const other = await ask.server('/b', { key: 'acp:agy/b', signal: new AbortController().signal });
  const active = localAsk(first, 'first task', 'shared');
  await ready;
  const refused = await progressDeadline(localAsk(other, 'second task', 'shared'));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'dsh-session-busy');
  assert.equal(dsh.calls.filter(call => call[0] === 'prompt').length, 1);
  finish();
  assert.equal((await active).status, 200);
});


const progressDeadline = async promise => {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('MCP fixture deadline')), 5000); })]); }
  finally { clearTimeout(timer); }
};
const progressUntil = async predicate => {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'MCP fixture did not reach the expected state');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

/** Fake loopback only; the real stdio module sees no test environment switch. */
async function progressFixture(t, { clock = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mcp-progress-'));
  const requests = [], frames = [], responses = new Map(), clockReplies = new Map();
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const row = { body: JSON.parse(text), res, aborted: false };
    requests.push(row);
    res.on('close', () => { if (!res.writableEnded) row.aborted = true; });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const preload = join(root, 'clock.mjs');
  writeFileSync(preload, `
    import { mock } from 'node:test';
    mock.timers.enable({apis:['setInterval','setTimeout']});
    process.on('message', message => {
      if (message.op === 'tick') {
        mock.timers.tick(message.ms);
        process.send({op:'ticked', id:message.id});
      }
    });
    process.send({op:'clock-ready'});
  `);
  const script = fileURLToPath(new URL('../bridge/dsh-go-bridge/lib/agents/dsh-ask-mcp.js', import.meta.url));
  const child = spawn(process.execPath, [...(clock ? ['--import', pathToFileURL(preload).href] : []), script], {
    env: { ...process.env, DSH_ASK_URL: `http://127.0.0.1:${server.address().port}/ask`, DSH_ASK_TOKEN: 'fixture-only', DSH_ASK_CWD: '/fixture', DSH_ASK_CONTEXT: 'opaque-test-context' },
    stdio: clock ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
  });
  let exited = false;
  const exit = new Promise(resolve => child.once('close', (...args) => { exited = true; resolve(args); }));
  t.after(async () => {
    for (const row of requests) row.res.destroy();
    child.kill('SIGKILL');
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await progressDeadline(exit);
    rmSync(root, { recursive: true, force: true });
  });
  let ready;
  const clockReady = new Promise(resolve => { ready = resolve; });
  child.on('message', message => {
    if (message.op === 'clock-ready') ready();
    if (message.op === 'ticked') clockReplies.get(message.id)?.();
  });
  child.stderr.resume();
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    frames.push(message);
    responses.get(message.id)?.(message);
    responses.delete(message.id);
  });
  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  const call = (id, method, params) => new Promise(resolve => {
    responses.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  if (clock) await progressDeadline(clockReady);
  await progressDeadline(call('init', 'initialize', { protocolVersion: '2025-11-25', capabilities: {} }));
  notify('notifications/initialized', {});
  let next = 0;
  const tick = async ms => {
    const id = ++next;
    await progressDeadline(new Promise(resolve => { clockReplies.set(id, resolve); child.send({ op: 'tick', id, ms }); }));
    clockReplies.delete(id);
    // IPC and stdout are different streams; a ping reply is the stdout barrier.
    await progressDeadline(call(`barrier-${id}`, 'ping', {}));
  };
  const progress = token => frames.filter(frame => frame.method === 'notifications/progress' && (token === undefined || frame.params.progressToken === token));
  const finish = (index, body = { sessionId: 's1', reason: 'idle', text: 'done' }, status = 200) => {
    requests[index].res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  return { child, requests, frames, call, notify, tick, progress, finish, exited: () => exited, exit };
}

test('MCP progress accepts zero and string tokens, increases, and has no invented total', async t => {
  const fixture = await progressFixture(t);
  const tokens = [0, 'progress-call', ''];
  const results = tokens.map((token, index) => fixture.call(index + 10, 'tools/call', { name: 'ask_dsh', arguments: { prompt: `wait-${index}` }, _meta: { progressToken: token } }));
  await progressUntil(() => fixture.requests.length === tokens.length);
  await fixture.tick(30_000);
  await fixture.tick(30_000);
  for (const token of tokens) {
    const updates = fixture.progress(token);
    assert.ok(updates.length >= 2, 'the requested operation should report waiting progress');
    for (const [index, update] of updates.entries()) {
      assert.equal(Object.hasOwn(update, 'id'), false);
      assert.equal(Object.hasOwn(update.params, 'total'), false);
      assert.equal(typeof update.params.message, 'string');
      assert.equal(Number.isFinite(update.params.progress), true);
      if (index > 0) assert.ok(update.params.progress > updates[index - 1].params.progress);
    }
  }
  tokens.forEach((_, index) => fixture.finish(index));
  await progressDeadline(Promise.all(results));
});

test('MCP calls without a valid metadata token never send progress', async t => {
  const fixture = await progressFixture(t);
  const tokens = [undefined, null, false, 0.5, {}, []];
  const results = tokens.map((token, index) => fixture.call(index + 10, 'tools/call', {
    name: 'ask_dsh', arguments: { prompt: `wait-${index}`, _meta: { progressToken: 'wrong-place' } },
    ...(token === undefined ? {} : { _meta: { progressToken: token } }),
  }));
  await progressUntil(() => fixture.requests.length === tokens.length);
  await fixture.tick(60_000);
  assert.deepEqual(fixture.progress(), []);
  tokens.forEach((_, index) => fixture.finish(index));
  await progressDeadline(Promise.all(results));
});

test('parallel MCP progress belongs to each call and stops independently on success', async t => {
  const fixture = await progressFixture(t);
  const first = fixture.call(10, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'first' }, _meta: { progressToken: 'first' } });
  await progressUntil(() => fixture.requests.length === 1);
  await fixture.tick(30_000);
  assert.ok(fixture.progress('first').length > 0);
  const second = fixture.call(11, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'second' }, _meta: { progressToken: 0 } });
  await progressUntil(() => fixture.requests.length === 2);
  await fixture.tick(30_000);
  assert.ok(fixture.progress(0).length > 0);
  fixture.finish(0);
  await progressDeadline(first);
  const firstCount = fixture.progress('first').length, secondCount = fixture.progress(0).length;
  await fixture.tick(60_000);
  assert.equal(fixture.progress('first').length, firstCount);
  assert.ok(fixture.progress(0).length > secondCount);
  fixture.finish(1);
  await progressDeadline(second);
  const all = fixture.progress().length;
  await fixture.tick(60_000);
  assert.equal(fixture.progress().length, all);
});

test('MCP progress stops after a failed DSH result', async t => {
  const fixture = await progressFixture(t);
  const done = fixture.call(10, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'fail' }, _meta: { progressToken: 'failure' } });
  await progressUntil(() => fixture.requests.length === 1);
  await fixture.tick(30_000);
  assert.ok(fixture.progress().length > 0);
  fixture.finish(0, { sessionId: 's1', reason: 'failed', text: 'scripted failure' });
  assert.equal((await progressDeadline(done)).result.isError, true);
  const count = fixture.progress().length;
  await fixture.tick(60_000);
  assert.equal(fixture.progress().length, count);
});

test('MCP cancellation stops progress and aborts only its outstanding HTTP call', async t => {
  const fixture = await progressFixture(t);
  void fixture.call(10, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'cancel' }, _meta: { progressToken: 'cancelled' } });
  await progressUntil(() => fixture.requests.length === 1);
  const other = fixture.call(11, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'keep waiting' }, _meta: { progressToken: 'other' } });
  await progressUntil(() => fixture.requests.length === 2);
  await fixture.tick(30_000);
  assert.ok(fixture.progress('cancelled').length > 0);
  fixture.notify('notifications/cancelled', { requestId: 10 });
  await progressUntil(() => fixture.requests[0].aborted);
  assert.equal(fixture.requests[1].aborted, false);
  const count = fixture.progress('cancelled').length, otherCount = fixture.progress('other').length;
  await fixture.tick(60_000);
  assert.equal(fixture.progress('cancelled').length, count);
  assert.ok(fixture.progress('other').length > otherCount);
  assert.equal(fixture.frames.some(frame => frame.id === 10), false);
  fixture.finish(1);
  await progressDeadline(other);
});

test('MCP stdin close aborts outstanding calls and exits without a live heartbeat timer', async t => {
  // Real timers here: EOF must not leave the new 30-second interval alive.
  const fixture = await progressFixture(t, { clock: false });
  void fixture.call(10, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'orphan' }, _meta: { progressToken: 0 } });
  await progressUntil(() => fixture.requests.length === 1);
  fixture.child.stdin.end();
  await progressUntil(() => fixture.requests[0].aborted);
  assert.deepEqual(await progressDeadline(fixture.exit), [0, null]);
  assert.equal(fixture.frames.some(frame => frame.id === 10), false);
});

test('the stdio MCP forwards the host context without using the tool arguments as authority', async t => {
  const fixture = await progressFixture(t);
  const done = fixture.call(10, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'question', contextId: 'untrusted-tool-argument' } });
  await progressUntil(() => fixture.requests.length === 1);
  assert.equal(fixture.requests[0].body.contextId, 'opaque-test-context');
  assert.equal(fixture.requests[0].body.prompt, 'question');
  assert.equal(fixture.requests[0].body.cwd, '/fixture');
  fixture.finish(0);
  await progressDeadline(done);
});

for (const kind of ['completed', 'error']) test(`a later turn cannot change the ${kind} result at the wait cursor`, async () => {
  const own = kind === 'completed' ? { kind } : { kind, error: { message: 'the requested turn failed' } };
  const later = kind === 'completed' ? { kind: 'error', error: { message: 'another turn failed' } } : { kind: 'completed' };
  const dsh = controller([{ reason: 'idle', state: { cursor: 8 }, output: { records: [] } }]);
  const ends = [
    { type: 'turn/end', seq: 7, data: { reason: own } },
    { type: 'turn/end', seq: 11, data: { reason: later } },
  ];
  dsh.events = async request => ({
    cursor: request.throughSeq ?? 12,
    records: ends.filter(event => event.seq <= (request.throughSeq ?? 12)).map(event => ({ type: 'event', event })),
  });
  const answer = await askDsh(dsh, { prompt: 'one task', sessionId: 's1' }, new AbortController().signal);
  assert.deepEqual(answer, { sessionId: 's1', reason: kind === 'completed' ? 'idle' : 'failed', text: own.error?.message ?? '' });
  assert.equal(dsh.calls.filter(call => call[0] === 'prompt').length, 1);
});
