// API keys Claude Code and Codex run on instead of an account sign-in, set up
// from DSH Go. A key is one of dsh-TUI's relay channels: a row in the
// backend's channels.json (its data directory) whose token lives in the DSH
// credential store (~/.dsh/.credentials.yaml, 0600). Both backends read the
// active row at every spawn, so the next session runs on it and sessions
// already open keep their route; with no active row the CLI uses its own
// sign-in. A key never leaves the host: views carry its last four characters.
//
// Token refs are DSH Go's own (CHANNEL_DSH_GO_<BACKEND>_<ID>_TOKEN): dsh-TUI
// keeps its channels elsewhere but shares the credential store, and removing
// a key here must not erase a token one of its channels still uses.
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentError } from './errors.js';

export const API_KEY_BACKENDS = new Set(['claude', 'codex']);
// Claude Code picks its model from these; one model serves every slot, as
// the vendors' Claude Code guides set them.
const CLAUDE_MODEL_ENV = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'];

const text = (value, max) => (typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined);
const storeFailed = () => new AgentError('api-key-store-failed', 'the API key could not be saved on this host');

/** The stores one backend's keys live in (the vendored dsh-TUI ones). */
function storesOf(module, backend, dir, debug) {
  if (!API_KEY_BACKENDS.has(backend)) throw new AgentError('unsupported', `${backend} takes no API key here`);
  const claude = backend === 'claude';
  return {
    backend, dir,
    channels: claude ? module.fileClaudeChannels(dir, debug) : module.fileCodexChannels(dir, debug),
    prefs: claude ? module.fileClaudePrefs(dir, debug) : module.fileCodexPrefs(dir, debug),
    tokens: module.fileChannelTokens(undefined, debug),
    ref: id => module.channelTokenRef(`dsh-go-${backend}-${id}`),
  };
}

const modelOf = (backend, channel) => (backend === 'claude' ? channel.env?.ANTHROPIC_MODEL : Object.keys(channel.models ?? {})[0]);

function rowOf(stores, channel) {
  const token = channel.tokenRef === undefined ? undefined : stores.tokens.read(channel.tokenRef);
  const model = modelOf(stores.backend, channel);
  return {
    id: channel.id, name: channel.name,
    ...(channel.baseUrl === undefined ? {} : { baseUrl: channel.baseUrl }),
    ...(model === undefined ? {} : { model }),
    ...(token === undefined ? {} : { keyTail: token.slice(-4) }),
  };
}

function view(stores) {
  const data = stores.channels.read();
  return { backend: stores.backend, active: data.active ?? null, keys: data.channels.map(channel => rowOf(stores, channel)) };
}

/**
 * The new route's own default model for the next session: the model a
 * previous route remembered may not exist on this one. Claude Code takes a
 * key's model from the channel env, Codex only from the remembered pick.
 */
function resetModel(stores, model) {
  stores.prefs.write({ model: stores.backend === 'codex' ? model ?? null : null });
}

function activate(stores, id) {
  stores.channels.setActive(id);
  const data = stores.channels.read();
  if (data.active !== id) throw storeFailed();
  resetModel(stores, modelOf(stores.backend, data.channels.find(channel => channel.id === id)));
}

/** No active channel: the CLI's own sign-in. The stores have no way to say so; the row stays. */
function deactivate(stores) {
  const file = join(stores.dir, 'channels.json');
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw storeFailed();
  }
  if (data?.active === undefined) return;
  delete data.active;
  try {
    const temporary = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } catch {
    throw storeFailed();
  }
  resetModel(stores);
}

/** The active key as the backend list names it; listing never opens the credential store. */
export function activeApiKey(dir) {
  let data;
  try {
    data = JSON.parse(readFileSync(join(dir, 'channels.json'), 'utf8'));
  } catch {
    return undefined;
  }
  const channel = typeof data?.active === 'string' && Array.isArray(data.channels)
    ? data.channels.find(row => row?.id === data.active) : undefined;
  return channel === undefined ? undefined : { id: channel.id, name: channel.name || channel.id };
}

export function listApiKeys(module, backend, dir, debug) {
  return view(storesOf(module, backend, dir, debug));
}

/** Saves `{name, baseUrl, key, model?}` (a key of the same name is replaced) and runs new sessions on it. */
export function saveApiKey(module, backend, dir, raw, debug) {
  const stores = storesOf(module, backend, dir, debug);
  const name = text(raw?.name, 128);
  const key = text(raw?.key, 8192);
  const baseUrl = text(raw?.baseUrl, 2048);
  const model = text(raw?.model, 256);
  if (!name || !key || !baseUrl) throw new AgentError('bad-request', 'an API key needs a name, a base URL and the key');
  // It ends up in a request header.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new AgentError('api-key-invalid', 'an API key is printable ASCII without spaces');
  let url;
  try {
    url = module.validateCodexBaseUrl(baseUrl);
  } catch {
    throw new AgentError('api-key-url-invalid', 'the base URL must be https (http only for localhost), without credentials, query or fragment');
  }
  const id = module.channelProfileSlug(name);
  const tokenRef = stores.ref(id);
  stores.tokens.write(tokenRef, key);
  if (stores.tokens.read(tokenRef) !== key) throw storeFailed();
  stores.channels.save(backend === 'claude'
    // The vendors document their base URLs without the trailing slash URL parsing adds to a bare host.
    ? { id, name, baseUrl: url.replace(/\/$/, ''), tokenRef, ...(model ? { env: Object.fromEntries(CLAUDE_MODEL_ENV.map(env => [env, model])) } : {}) }
    // A mapped model joins the session's model list.
    : { id, name, baseUrl: url, tokenRef, ...(model ? { models: { [model]: model } } : {}) });
  activate(stores, id);
  return view(stores);
}

/** `id` null goes back to the account sign-in. */
export function useApiKey(module, backend, dir, id, debug) {
  const stores = storesOf(module, backend, dir, debug);
  if (id === null) deactivate(stores);
  else if (stores.channels.read().channels.some(channel => channel.id === id)) activate(stores, id);
  else throw new AgentError('unknown-api-key', 'no such API key on this host');
  return view(stores);
}

export function removeApiKey(module, backend, dir, id, debug) {
  const stores = storesOf(module, backend, dir, debug);
  const before = stores.channels.read();
  const channel = before.channels.find(row => row.id === id);
  if (channel === undefined) throw new AgentError('unknown-api-key', 'no such API key on this host');
  stores.channels.remove(id);
  if (stores.channels.read().channels.some(row => row.id === id)) throw storeFailed();
  // A ref this host did not make (a hand edit) may belong to someone else.
  if (channel.tokenRef === stores.ref(id)) stores.tokens.erase(channel.tokenRef);
  if (before.active === id) resetModel(stores);
  return view(stores);
}
