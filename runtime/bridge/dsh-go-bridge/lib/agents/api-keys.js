// Keys configured from DSH Go live in the DSH credential store. Claude Code
// and Codex use dsh-TUI relay channels; agy keeps its own key metadata and
// receives GEMINI_API_KEY at spawn. Existing processes keep their route.
// With no active key, the CLI keeps its own environment and sign-in.
// A key never leaves the host: views carry its last four characters.
//
// Token refs are DSH Go's own (CHANNEL_DSH_GO_<BACKEND>_<ID>_TOKEN): dsh-TUI
// keeps its channels elsewhere but shares the credential store, and removing
// a key here must not erase a token one of its channels still uses.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentError } from './errors.js';

export const API_KEY_BACKENDS = new Set(['claude', 'codex', 'acp:agy']);
// Claude Code picks its model from these; one model serves every slot, as
// the vendors' Claude Code guides set them.
const CLAUDE_MODEL_ENV = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'];

const text = (value, max) => (typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined);
const storeFailed = () => new AgentError('api-key-store-failed', 'the API key could not be read or saved on this host');

// agy takes an official Gemini key, not a Claude/Codex relay URL or model.
function agyMetadata(dir) {
  const file = join(dir, 'api-keys.json');
  const read = () => {
    let data;
    try { data = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return { active: null, keys: [] };
      throw storeFailed();
    }
    if (!Array.isArray(data?.keys) || !(data.active === null || typeof data.active === 'string')
      || data.keys.some(row => typeof row?.id !== 'string' || typeof row.name !== 'string' || typeof row.tokenRef !== 'string')) {
      throw storeFailed();
    }
    return data;
  };
  const update = change => {
    const data = read();
    change(data);
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
    } catch {
      try { rmSync(temporary, { force: true }); } catch {}
      throw storeFailed();
    }
  };
  return {
    read() { const data = read(); return { active: data.active, channels: data.keys }; },
    save(row) {
      update(data => {
        const index = data.keys.findIndex(key => key.id === row.id);
        if (index < 0) data.keys.push(row);
        else data.keys[index] = row;
      });
    },
    setActive(id) { update(data => { data.active = id; }); },
    remove(id) {
      update(data => {
        data.keys = data.keys.filter(key => key.id !== id);
        if (data.active === id) data.active = null;
      });
    },
  };
}

/** Backend metadata shares only the credential store, not relay semantics. */
function storesOf(module, backend, dir, debug) {
  if (!API_KEY_BACKENDS.has(backend)) throw new AgentError('unsupported', `${backend} takes no API key here`);
  const claude = backend === 'claude';
  const agy = backend === 'acp:agy';
  return {
    backend, dir,
    channels: agy ? agyMetadata(dir) : claude ? module.fileClaudeChannels(dir, debug) : module.fileCodexChannels(dir, debug),
    prefs: agy ? undefined : claude ? module.fileClaudePrefs(dir, debug) : module.fileCodexPrefs(dir, debug),
    tokens: module.fileChannelTokens(undefined, debug),
    ref: id => module.channelTokenRef(`dsh-go-${backend}-${id}`),
  };
}

const modelOf = (backend, channel) => (backend === 'claude' ? channel.env?.ANTHROPIC_MODEL
  : backend === 'codex' ? Object.keys(channel.models ?? {})[0] : undefined);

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
  if (stores.backend === 'acp:agy') return;
  stores.prefs.write({ model: stores.backend === 'codex' ? model ?? null : null });
}

function activate(stores, id) {
  stores.channels.setActive(id);
  const data = stores.channels.read();
  if (data.active !== id) throw storeFailed();
  resetModel(stores, modelOf(stores.backend, data.channels.find(channel => channel.id === id)));
}

/** Drop the managed override while retaining the saved key. */
function deactivate(stores) {
  if (stores.backend === 'acp:agy') {
    stores.channels.setActive(null);
    return;
  }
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
export function activeApiKey(dir, backend) {
  const agy = backend === 'acp:agy';
  let data;
  try {
    data = JSON.parse(readFileSync(join(dir, agy ? 'api-keys.json' : 'channels.json'), 'utf8'));
  } catch {
    return undefined;
  }
  const rows = agy ? data?.keys : data?.channels;
  const channel = typeof data?.active === 'string' && Array.isArray(rows)
    ? rows.find(row => row?.id === data.active) : undefined;
  return channel === undefined ? undefined : { id: channel.id, name: channel.name || channel.id };
}

/** A missing selected credential is an error, never an account/key fallback. */
export function agyApiKeyEnv(module, dir, debug) {
  const stores = storesOf(module, 'acp:agy', dir, debug);
  const data = stores.channels.read();
  if (data.active === null) return {};
  const channel = data.channels.find(row => row.id === data.active);
  const key = channel && stores.tokens.read(channel.tokenRef);
  if (!key) throw storeFailed();
  return { GEMINI_API_KEY: key };
}

export function listApiKeys(module, backend, dir, debug) {
  return view(storesOf(module, backend, dir, debug));
}

/** Saves a key under its name; Claude/Codex also require baseUrl and accept model. */
export function saveApiKey(module, backend, dir, raw, debug) {
  const stores = storesOf(module, backend, dir, debug);
  const name = text(raw?.name, 128);
  const key = text(raw?.key, 8192);
  const baseUrl = text(raw?.baseUrl, 2048);
  const model = text(raw?.model, 256);
  const agy = backend === 'acp:agy';
  if (!name || !key || (!agy && !baseUrl)) throw new AgentError('bad-request', agy
    ? 'an API key needs a name and the key' : 'an API key needs a name, a base URL and the key');
  if (agy && [raw?.baseUrl, raw?.model].some(value => value != null && (typeof value !== 'string' || value.trim() !== ''))) {
    throw new AgentError('bad-request', 'agy API keys do not configure a base URL or model');
  }
  // It ends up in a request header.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new AgentError('api-key-invalid', 'an API key is printable ASCII without spaces');
  let url;
  if (!agy) {
    try {
      url = module.validateCodexBaseUrl(baseUrl);
    } catch {
      throw new AgentError('api-key-url-invalid', 'the base URL must be https (http only for localhost), without credentials, query or fragment');
    }
  }
  const id = module.channelProfileSlug(name);
  const tokenRef = stores.ref(id);
  stores.tokens.write(tokenRef, key);
  if (stores.tokens.read(tokenRef) !== key) throw storeFailed();
  stores.channels.save(agy ? { id, name, tokenRef } : backend === 'claude'
    // The vendors document their base URLs without the trailing slash URL parsing adds to a bare host.
    ? { id, name, baseUrl: url.replace(/\/$/, ''), tokenRef, ...(model ? { env: Object.fromEntries(CLAUDE_MODEL_ENV.map(env => [env, model])) } : {}) }
    // A mapped model joins the session's model list.
    : { id, name, baseUrl: url, tokenRef, ...(model ? { models: { [model]: model } } : {}) });
  activate(stores, id);
  return view(stores);
}

/** `id` null leaves the CLI's own environment and sign-in in charge. */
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
