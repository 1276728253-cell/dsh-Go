// Shared agent commands. A carrier supplies attachment ownership; commands
// never reconnect, retry an input, or choose another backend.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AgentError } from './hub.js';

const MAX_MESSAGE = 4 * 1024 * 1024;
const TARGET_KINDS = new Set(['create', 'resume']);
const PLACEMENTS = new Set(['turn', 'steer', 'followup', 'now']);
const DECISIONS = new Set(['allow-once', 'allow-always', 'reject']);
export const agentString = (value, max = 4096) => (typeof value === 'string' && value.length <= max ? value : undefined);
const str = agentString;
const bad = message => new AgentError('bad-request', message);

/** Agents start as plain processes: no shell expands `~`, so the bridge does. */
const folderOf = cwd => (cwd === '~' ? homedir() : cwd?.startsWith('~/') ? join(homedir(), cwd.slice(2)) : cwd);

function targetOf(raw) {
  if (!raw || !TARGET_KINDS.has(raw.kind)) throw bad('target.kind must be create or resume');
  if (raw.kind === 'create') return { kind: 'create', cwd: folderOf(str(raw.cwd)) || homedir() };
  const sessionId = str(raw.sessionId, 512);
  if (!sessionId) throw bad('target.sessionId is required');
  const cwd = folderOf(str(raw.cwd));
  return { kind: 'resume', sessionId, ...(cwd ? { cwd } : {}) };
}

function decisionOf(raw) {
  if (!raw || !DECISIONS.has(raw.kind)) throw bad('decision.kind must be allow-once, allow-always or reject');
  if (raw.kind === 'reject') return { kind: 'reject', ...(str(raw.message) ? { message: raw.message } : {}) };
  if (raw.kind === 'allow-always') return { kind: 'allow-always', ...(str(raw.optionId, 512) ? { optionId: raw.optionId } : {}) };
  return { kind: 'allow-once' };
}

function taskIdOf(message) {
  const taskId = str(message.taskId, 512);
  if (!taskId) throw bad('taskId is required');
  return taskId;
}

function cancelTargetOf(raw) {
  if (raw === undefined || raw === null) return undefined;
  const instanceId = str(raw.instanceId, 128);
  if (!instanceId || !Number.isSafeInteger(raw.turnToken) || raw.turnToken < 1) throw bad('target needs instanceId and a positive integer turnToken');
  return { instanceId, turnToken: raw.turnToken };
}

/** Default unary snapshot: briefly borrow an attachment and retain no listener. */
export async function agentSnapshot(hub, key) {
  const attach = await hub.prepareAttachment(key);
  const { detach, ...view } = attach(() => {});
  detach();
  return view;
}

export function createAgentCommands(hub, {
  attach = key => agentSnapshot(hub, key),
  push = () => {},
} = {}) {
  return {
    async 'custom-agents'() {
      return { agents: await hub.customAgents() };
    },
    async 'custom-agent-add'(message) {
      return hub.addCustomAgent(message.agent);
    },
    async 'custom-agent-remove'(message) {
      await hub.removeCustomAgent(str(message.backend, 128) ?? '');
      return {};
    },
    async 'api-keys'(message) {
      return hub.apiKeys(str(message.backend, 128) ?? '');
    },
    async 'api-key-save'(message) {
      const { name, baseUrl, key, model } = message;
      return hub.saveApiKey(str(message.backend, 128) ?? '', { name, baseUrl, key, model });
    },
    // `keyId`, not `id`: `id` is the channel request's own.
    async 'api-key-use'(message) {
      // null: back to the account sign-in.
      const keyId = message.keyId === null ? null : str(message.keyId, 128);
      if (keyId === undefined) throw bad('keyId must be a key id or null');
      return hub.useApiKey(str(message.backend, 128) ?? '', keyId);
    },
    async 'api-key-remove'(message) {
      return hub.removeApiKey(str(message.backend, 128) ?? '', str(message.keyId, 128) ?? '');
    },
    async list(message) {
      return { backends: await hub.list({ locale: message.lang, refresh: message.refresh === true }), live: hub.liveSessions() };
    },
    async sessions(message) {
      return { sessions: await hub.sessions(str(message.backend, 128) ?? '', { cwd: str(message.cwd), locale: message.lang }) };
    },
    async install(message) {
      const backend = str(message.backend, 128) ?? '';
      return hub.install(backend, progress => push({ op: 'install-progress', backend, requestId: message.id, ...progress }));
    },
    async auth(message) {
      // With a backend: sign that CLI in on the host. With a key: a live session's own sign-in.
      if (message.backend !== undefined) {
        if (!['status', 'login', 'cancel'].includes(message.action)) throw bad('action must be status, login or cancel');
        return hub.authBackend(str(message.backend, 128) ?? '', message.action, str(message.loginId, 128), message.force === true);
      }
      if (message.action !== 'status' && message.action !== 'login') throw bad('action must be status or login');
      return hub.auth(str(message.key, 1024) ?? '', message.action);
    },
    async open(message) {
      const backendId = str(message.backend, 128);
      if (!backendId) throw bad('backend is required');
      const key = await hub.start({ backendId, target: targetOf(message.target), locale: message.lang });
      return attach(key);
    },
    async attach(message) {
      return attach(str(message.key, 1024) ?? '');
    },
    async close(message) {
      await hub.close(str(message.key, 1024) ?? '');
      return {};
    },
    async capabilities(message) {
      return hub.capabilities(str(message.key, 1024) ?? '');
    },
    handoff(message) {
      const packet = hub.handoff(str(message.key, 1024) ?? '');
      if (Buffer.byteLength(JSON.stringify({ id: message.id, ok: true, result: packet })) > MAX_MESSAGE) {
        throw new AgentError('handoff-too-large', 'handoff exceeds the channel message limit');
      }
      return packet;
    },
    async submit(message) {
      const text = str(message.input?.text, 1024 * 1024);
      const clientMessageId = str(message.input?.clientMessageId, 256);
      if (text === undefined || !clientMessageId) throw bad('input.text and input.clientMessageId are required');
      const placement = PLACEMENTS.has(message.placement) ? message.placement : 'turn';
      const images = message.input.images;
      return hub.submit(str(message.key, 1024) ?? '', { text, clientMessageId, ...(images === undefined ? {} : { images }) }, placement);
    },
    async cancel(message) {
      return hub.cancel(str(message.key, 1024) ?? '', message.cause === 'interrupt' ? 'interrupt' : 'user', cancelTargetOf(message.target));
    },
    submission(message) {
      const clientMessageId = str(message.clientMessageId, 256);
      if (!clientMessageId) throw bad('clientMessageId is required');
      return hub.submission(str(message.key, 1024) ?? '', clientMessageId);
    },
    permission(message) {
      hub.respondPermission(str(message.key, 1024) ?? '', str(message.requestId, 512) ?? '', decisionOf(message.decision));
      return {};
    },
    question(message) {
      const answers = message.answers === null ? null : Array.isArray(message.answers?.answers) ? message.answers : undefined;
      if (answers === undefined) throw bad('answers must be { answers: [...] } or null');
      hub.answerQuestion(str(message.key, 1024) ?? '', str(message.requestId, 512) ?? '', answers);
      return {};
    },
    async model(message) {
      const model = str(message.model, 256);
      if (!model) throw bad('model is required');
      return hub.setModel(str(message.key, 1024) ?? '', model);
    },
    async mode(message) {
      const mode = str(message.mode, 256);
      if (!mode) throw bad('mode is required');
      await hub.setMode(str(message.key, 1024) ?? '', mode);
      return {};
    },
    async effort(message) {
      const effort = message.effort === null ? null : str(message.effort, 256);
      if (effort === undefined || effort === '') throw bad('effort must be a level id or null');
      return (await hub.setEffort(str(message.key, 1024) ?? '', effort)) ?? {};
    },
    async compact(message) {
      await hub.compact(str(message.key, 1024) ?? '');
      return {};
    },
    async init(message) {
      await hub.init(str(message.key, 1024) ?? '');
      return {};
    },
    async context(message) {
      return hub.contextUsage(str(message.key, 1024) ?? '');
    },
    async 'task-stop'(message) {
      return { stopped: await hub.stopTask(str(message.key, 1024) ?? '', taskIdOf(message)) };
    },
    async 'task-output'(message) {
      return { text: await hub.taskOutput(str(message.key, 1024) ?? '', taskIdOf(message)) };
    },
    async account(message) {
      return hub.account(str(message.key, 1024) ?? '');
    },
    async commands(message) {
      return { commands: await hub.commands(str(message.key, 1024) ?? '') };
    },
    async inventory(message) {
      return hub.inventory(str(message.key, 1024) ?? '');
    },
    async 'instruction-file'(message) {
      const path = str(message.path);
      if (!path) throw bad('path is required');
      return hub.instructionFile(str(message.key, 1024) ?? '', path);
    },
    async 'instruction-file-save'(message) {
      const path = str(message.path), text = str(message.text, MAX_MESSAGE);
      if (!path || text === undefined) throw bad('path and text are required');
      return hub.saveInstructionFile(str(message.key, 1024) ?? '', path, text);
    },
  };
}

export function agentFailure(error) {
  return { code: error instanceof AgentError ? error.code : 'failed', message: String(error?.message ?? error) };
}

export async function runAgentCommand(commands, message) {
  try {
    if (!Object.hasOwn(commands, message?.op)) throw new AgentError('unknown-op', `unknown op ${String(message?.op)}`);
    return { ok: true, result: await commands[message.op](message) };
  } catch (error) {
    return { ok: false, error: agentFailure(error) };
  }
}
