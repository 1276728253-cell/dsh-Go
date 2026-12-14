// One bounded, read-only observer. Capabilities may await; attach plus the
// first retained snapshot is synchronous, before the next backend delta.
import { AgentError } from './hub.js';
import { agentFailure } from './commands.js';

const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const DONE = Object.freeze({ value: undefined, done: true });

// Public Typert RemoteError uses this structural marker across realms/bundles.
export function remoteAgentError(error) {
  const { code, message } = agentFailure(error);
  return Object.assign(new AgentError(code, message), { isDSHRemoteError: true, details: {} });
}

export function watchAgent(hub, key, signals = []) {
  const queue = [], readers = new Set();
  let queuedBytes = 0, attachment, ended = false, failure;
  const wake = () => { for (const resolve of readers) resolve(); readers.clear(); };
  const detach = () => { attachment?.detach(); attachment = undefined; };
  const finish = (error, drain = false) => {
    if (ended) return;
    ended = true;
    failure = error && remoteAgentError(error);
    if (!drain) { queue.length = 0; queuedBytes = 0; }
    detach();
    for (const signal of signals) signal?.removeEventListener('abort', abort);
    wake();
  };
  const abort = () => finish();
  const enqueue = (message, first = false) => {
    if (ended) return;
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (queuedBytes + bytes > MAX_QUEUED_BYTES) {
      finish(new AgentError('watch-overflow', 'agent watch exceeded its buffered byte limit; attach again to reconcile'));
      return;
    }
    const entry = { message, bytes };
    if (first) queue.unshift(entry); else queue.push(entry);
    queuedBytes += bytes;
    wake();
  };
  const receive = message => {
    try { enqueue(message); if (message.op === 'closed') finish(undefined, true); }
    catch (error) { finish(error); }
  };
  for (const signal of signals) signal?.addEventListener('abort', abort, { once: true });
  if (signals.some(signal => signal?.aborted)) finish();
  void (async () => {
    if (ended) return;
    const capabilities = await hub.capabilities(key);
    if (ended) return;
    const next = hub.attach(key, receive);
    if (ended) { next.detach(); return; }
    attachment = next;
    const { detach: _detach, ...view } = next;
    enqueue({ op: 'attached', ...view, capabilities }, true);
  })().catch(finish);

  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      while (!queue.length && !ended) await new Promise(resolve => readers.add(resolve));
      if (failure) throw failure;
      const entry = queue.shift();
      if (!entry) return DONE;
      queuedBytes -= entry.bytes;
      return { value: entry.message, done: false };
    },
    async return() {
      finish(); queue.length = 0; queuedBytes = 0; failure = undefined;
      return DONE;
    },
  };
}
