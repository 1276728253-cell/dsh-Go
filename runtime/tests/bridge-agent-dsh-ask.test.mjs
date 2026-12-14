// ask_dsh: an agent the hub runs reaches DSH through the lent stdio MCP server.
// A scripted session controller stands in for DSH.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { askDsh, createDshAsk } from '../bridge/dsh-go-bridge/lib/agents/dsh-ask.js';

const reply = text => ({ type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'thinking', text: 'hmm' }, { type: 'text', text }] } } } });
const ended = (seq, kind = 'completed', message) => ({ type: 'turn/end', seq, data: { reason: { kind, ...(message ? { error: { message } } : {}) } } });
const idle = (cursor, text) => ({ reason: 'idle', state: { cursor }, output: { records: text === undefined ? [] : [reply(text)] } });
const never = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

// `ends` are turn/end events; a page only shows those up to the request's throughSeq.
function controller(waits, ends = []) {
  const calls = [];
  let created = 0;
  return {
    calls,
    status: { cursor: 4, running: false, queue: [], pendingInput: [] },
    async events(request) { return { records: ends.filter(event => event.seq <= request.throughSeq).map(event => ({ type: 'event', event })) }; },
    async create(request) { calls.push(['create', request]); return { sessionId: `s${++created}` }; },
    async state() { return this.status; },
    async prompt(request) { calls.push(['prompt', request.sessionId, request.content[0].text]); this.requestId = request.requestId; return { accepted: true }; },
    async wait(request) { calls.push(['wait', request.afterSeq]); return waits.shift(); },
    async cancel(request) { calls.push(['cancel', request.sessionId]); },
    async updateQueue(request) { calls.push(['remove', request.itemId]); },
  };
}

const ask = (dsh, prompt, sessionId) => askDsh(dsh, { prompt, sessionId, cwd: '/w' }, new AbortController().signal);

test('askDsh runs one turn in a new session and returns the final reply', async () => {
  const dsh = controller([
    { reason: 'timeout', state: { cursor: 4 }, output: { records: [] } },
    idle(5), // queued, no turn yet
    { reason: 'idle', state: { cursor: 9 }, output: { records: [reply('42'), reply('earlier')] } },
  ], [ended(2), ended(9)]);
  assert.deepEqual(await ask(dsh, 'six times seven?'), { sessionId: 's1', reason: 'idle', text: '42' });
  assert.deepEqual(dsh.calls, [['create', { cwd: '/w' }], ['prompt', 's1', 'six times seven?'], ['wait', 4], ['wait', 4], ['wait', 4]]);
});

test('a turn that ends in an error fails, even after a partial reply', async () => {
  const bare = controller([idle(8)], [ended(7, 'error', 'no model')]);
  assert.deepEqual(await ask(bare, 'hi'), { sessionId: 's1', reason: 'failed', text: 'no model' });
  const partial = controller([idle(8, 'half an answer')], [ended(7, 'error', 'context overflow')]);
  assert.deepEqual(await ask(partial, 'hi'), { sessionId: 's1', reason: 'failed', text: 'context overflow' });
});

test('the turn ending is read at the wait cursor, not past it', async () => {
  // The next turn already failed when the ending is read; this one completed.
  const dsh = controller([idle(8, 'done')], [ended(7), ended(11, 'error', 'later')]);
  assert.deepEqual(await ask(dsh, 'hi'), { sessionId: 's1', reason: 'idle', text: 'done' });
});

test('an empty prompt only waits; a busy session takes no new prompt', async () => {
  const dsh = controller([{ reason: 'input-required', state: { cursor: 5 }, output: { records: [] } }]);
  dsh.status = { cursor: 4, running: true, queue: [], pendingInput: ['approval'] };
  assert.deepEqual(await ask(dsh, '', 's7'), { sessionId: 's7', reason: 'input-required', text: '' });
  await assert.rejects(ask(dsh, 'another task', 's7'), { code: 'dsh-session-busy' });
  assert.deepEqual(dsh.calls, [['wait', 4]]);
});

test('an abandoned ask withdraws its queued prompt, or stops its running turn', async () => {
  const run = async queued => {
    const dsh = controller([]);
    dsh.wait = async (_request, signal) => never(signal);
    const abort = new AbortController();
    const asking = askDsh(dsh, { prompt: 'long job', sessionId: 's1' }, abort.signal);
    setImmediate(() => {
      if (queued) dsh.status = { ...dsh.status, queue: [{ id: 'other', rpcId: 'x' }, { id: 'mine', rpcId: dsh.requestId }] };
      abort.abort();
    });
    await assert.rejects(asking);
    return dsh.calls.at(-1);
  };
  assert.deepEqual(await run(true), ['remove', 'mine']);
  assert.deepEqual(await run(false), ['cancel', 's1']);
});

async function localAsk(entry, prompt, sessionId) {
  const response = await fetch(entry.env.DSH_ASK_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${entry.env.DSH_ASK_TOKEN}` },
    body: JSON.stringify({ prompt, sessionId, contextId: entry.env.DSH_ASK_CONTEXT }),
  });
  return { status: response.status, body: await response.json() };
}

function mcpClient(entry, t) {
  const child = spawn(entry.command, entry.args, { env: { ...process.env, ...entry.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const replies = new Map();
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); replies.get(m.id)?.(m); });
  const call = (id, method, params) => new Promise(resolve => {
    replies.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { child, call };
}

function longTask(t) {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const dsh = controller([], [ended(9), ended(20, 'error', 'later turn')]);
  let complete = false;
  dsh.finish = () => { complete = true; dsh.status = { ...dsh.status, cursor: 10, running: false }; };
  dsh.wait = async request => {
    dsh.calls.push(['wait', request.afterSeq]);
    if (!complete) {
      elapsed += Math.min(request.timeoutMs, 200 - elapsed);
      if (elapsed >= 200) dsh.finish();
    }
    return complete ? idle(10, request.afterSeq < 8 ? 'finished during the gap' : undefined)
      : { reason: 'timeout', state: { cursor: 5 }, output: { records: [] } };
  };
  const events = dsh.events;
  dsh.events = async request => { dsh.calls.push(['events', request.throughSeq]); return events(request); };
  return dsh;
}

test('the call timebox returns a normal MCP continuation without cancelling DSH', async t => {
  const dsh = longTask(t), service = createDshAsk(() => dsh, { maxWaitMs: 25 });
  t.after(() => service.close());
  const entry = await service.server('/w', { key: 'acp:agy/limited', signal: new AbortController().signal });
  const { child, call } = mcpClient(entry, t);
  await call(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} });
  const { result } = await call(2, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'long job' } });
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /still working/);
  assert.match(result.content[0].text, /session_id s1.*empty prompt/);
  assert.equal(dsh.calls.filter(call => call[0] === 'prompt').length, 1);
  assert.deepEqual(dsh.calls.filter(call => ['cancel', 'remove'].includes(call[0])), []);
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdin.end();
  await exited;
});

test('empty continuation retains its cursor and cancellation target until a terminal reply', async t => {
  const dsh = longTask(t), service = createDshAsk(() => dsh, { maxWaitMs: 25 });
  t.after(() => service.close());
  const entry = await service.server('/w', { key: 'acp:agy/resume', signal: new AbortController().signal });
  const first = await localAsk(entry, 'long job');
  dsh.finish();
  const next = await localAsk(entry, '', first.body.sessionId);
  assert.deepEqual(next, { status: 200, body: { sessionId: 's1', reason: 'idle', text: 'finished during the gap' } });
  assert.equal(first.body.reason, 'still-running');
  assert.deepEqual(dsh.calls.filter(call => call[0] === 'events'), [['events', 10]]);
  assert.equal((await localAsk(entry, '', 's1')).body.text, '');
  assert.deepEqual(dsh.calls.filter(call => call[0] === 'wait').slice(-2), [['wait', 4], ['wait', 10]]);
  assert.equal(dsh.calls.filter(call => call[0] === 'prompt').length, 1);
  assert.deepEqual(dsh.calls.filter(call => ['cancel', 'remove'].includes(call[0])), []);
  // Cancelling during the first state read withdraws only a previously submitted question.
  for (const continuing of [false, true]) {
    const stopped = controller([]), abort = new AbortController();
    stopped.state = async (_request, signal) => {
      stopped.calls.push(['state']);
      if (stopped.calls.length === 1) return never(signal);
      return { queue: [{ id: 'queued', rpcId: 'original-input' }] };
    };
    const waiting = askDsh(stopped, { prompt: continuing ? '' : 'new question', sessionId: 's1' }, abort.signal, {
      pending: continuing ? { sessionId: 's1', cursor: 4, requestId: 'original-input' } : undefined,
    });
    queueMicrotask(() => abort.abort());
    await assert.rejects(waiting, { name: 'AbortError' });
    assert.deepEqual(stopped.calls, continuing ? [['state'], ['state'], ['remove', 'queued']] : [['state']]);
  }
});

test('an agent keeps its DSH session across calls and reopens, until it ends', async t => {
  const dsh = controller(Array.from({ length: 5 }, (_, i) => idle(8 + i * 4, `reply ${i}`)), [8, 12, 16, 20, 24].map(seq => ended(seq)));
  const ask = createDshAsk(() => dsh);
  t.after(() => ask.close());
  const scope = new AbortController();
  const first = await ask.server('/a', { key: 'acp:agy/a', signal: scope.signal });
  const [one, two] = await Promise.all([localAsk(first, 'one'), localAsk(first, 'two')]);
  assert.deepEqual([one.body, two.body].map(body => [body.sessionId, body.text]), [['s1', 'reply 0'], ['s1', 'reply 1']]);
  assert.equal((await localAsk(first, 'explicit', 'chosen')).body.sessionId, 'chosen');
  scope.abort();
  assert.equal((await localAsk(first, 'too late')).status, 410);
  const reopened = await ask.server('/a', { key: 'acp:agy/a', signal: new AbortController().signal });
  assert.equal((await localAsk(reopened, 'after reopen')).body.sessionId, 'chosen');
  const other = await ask.server('/b', { key: 'acp:agy/b', signal: new AbortController().signal });
  assert.equal((await localAsk(other, 'other agent')).body.sessionId, 's2');
  assert.deepEqual(dsh.calls.filter(call => call[0] === 'prompt').map(call => call[1]), ['s1', 's1', 'chosen', 'chosen', 's2']);
});

test('the lent MCP server answers ask_dsh through the loopback endpoint, which wants its token', async t => {
  const dsh = controller([idle(6, 'done')], [ended(6)]);
  const ask = createDshAsk(() => dsh);
  t.after(() => ask.close());
  const entry = await ask.server('/project', { key: 'acp:agy/p', signal: new AbortController().signal });
  assert.equal(entry.name, 'dsh');
  assert.equal((await fetch(entry.env.DSH_ASK_URL, { method: 'POST', body: '{}' })).status, 404);

  const { child, call } = mcpClient(entry, t);
  assert.equal((await call(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })).result.serverInfo.name, 'dsh');
  assert.deepEqual((await call(2, 'tools/list', {})).result.tools.map(tool => tool.name), ['ask_dsh']);
  const result = (await call(3, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'finish it' }, _meta: { progressToken: 0 } })).result;
  assert.equal(result.content[0].text, 'done\n\n(DSH session_id: s1)');
  assert.deepEqual(dsh.calls[0], ['create', { cwd: '/project' }]);
  assert.equal((await call(4, 'server/discover', {})).error.code, -32601);

  // Closing its input (the agent exiting) drops an outstanding call and withdraws the DSH work.
  dsh.wait = async (_request, signal) => never(signal);
  const asked = new Promise(resolve => {
    const prompt = dsh.prompt;
    dsh.prompt = async request => { const accepted = await prompt.call(dsh, request); resolve(); return accepted; };
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask_dsh', arguments: { prompt: 'slow' } } })}\n`);
  await asked;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdin.end();
  await exited;
  for (let i = 0; i < 100 && dsh.calls.at(-1)[0] !== 'cancel'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(dsh.calls.at(-1), ['cancel', 's1']);
});
