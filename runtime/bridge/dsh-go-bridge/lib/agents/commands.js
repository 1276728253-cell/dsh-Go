// Shared agent commands. A carrier supplies attachment ownership; commands
// never reconnect, retry an input, or choose another backend.
import { AgentError } from './hub.js';

const TARGET_KINDS = new Set(['create', 'resume']);
const PLACEMENTS = new Set(['turn', 'steer', 'followup', 'now']);
const DECISIONS = new Set(['allow-once', 'allow-always', 'reject']);
export const agentString = (value, max = 4096) => (typeof value === 'string' && value.length <= max ? value : undefined);
const bad = message => new AgentError('bad-request', message);

function targetOf(raw) {
  if (!raw || !TARGET_KINDS.has(raw.kind)) throw bad('target.kind must be create or resume');
  if (raw.kind === 'create') {
    const cwd = agentString(raw.cwd);
    if (!cwd) throw bad('target.cwd is required');
    return { kind: 'create', cwd };
  }
  const sessionId = agentString(raw.sessionId, 512);
  if (!sessionId) throw bad('target.sessionId is required');
  const cwd = agentString(raw.cwd);
  return { kind: 'resume', sessionId, ...(cwd ? { cwd } : {}) };
}

function decisionOf(raw) {
  if (!raw || !DECISIONS.has(raw.kind)) throw bad('decision.kind must be allow-once, allow-always or reject');
  if (raw.kind === 'reject') return { kind: 'reject', ...(agentString(raw.message) ? { message: raw.message } : {}) };
  if (raw.kind === 'allow-always') return { kind: 'allow-always', ...(agentString(raw.optionId, 512) ? { optionId: raw.optionId } : {}) };
  return { kind: 'allow-once' };
}

function taskIdOf(message) {
  const taskId = agentString(message.taskId, 512);
  if (!taskId) throw bad('taskId is required');
  return taskId;
}

/** Default unary snapshot: briefly borrow an attachment and retain no listener. */
export function agentSnapshot(hub, key, capabilities) {
  const { detach, ...view } = hub.attach(key, () => {});
  detach();
  return { ...view, capabilities };
}

export function createAgentCommands(hub, { attach = (key, capabilities) => agentSnapshot(hub, key, capabilities) } = {}) {
  return {
    async list(message) {
      return { backends: await hub.list({ locale: message.lang, refresh: message.refresh === true }), live: hub.liveSessions() };
    },
    async sessions(message) {
      return { sessions: await hub.sessions(agentString(message.backend, 128) ?? '', { cwd: agentString(message.cwd), locale: message.lang }) };
    },
    install(message) { return hub.install(agentString(message.backend, 128) ?? ''); },
    async open(message) {
      const backendId = agentString(message.backend, 128);
      if (!backendId) throw bad('backend is required');
      const key = await hub.start({ backendId, target: targetOf(message.target), locale: message.lang });
      const capabilities = await hub.capabilities(key);
      return attach(key, capabilities);
    },
    async attach(message) {
      const key = agentString(message.key, 1024) ?? '';
      const capabilities = await hub.capabilities(key);
      return attach(key, capabilities);
    },
    async close(message) {
      await hub.close(agentString(message.key, 1024) ?? '');
      return {};
    },
    capabilities(message) { return hub.capabilities(agentString(message.key, 1024) ?? ''); },
    submit(message) {
      const text = agentString(message.input?.text, 1024 * 1024);
      const clientMessageId = agentString(message.input?.clientMessageId, 256);
      if (text === undefined || !clientMessageId) throw bad('input.text and input.clientMessageId are required');
      const placement = PLACEMENTS.has(message.placement) ? message.placement : 'turn';
      return hub.submit(agentString(message.key, 1024) ?? '', { text, clientMessageId }, placement);
    },
    cancel(message) {
      return hub.cancel(agentString(message.key, 1024) ?? '', message.cause === 'interrupt' ? 'interrupt' : 'user');
    },
    permission(message) {
      hub.respondPermission(agentString(message.key, 1024) ?? '', agentString(message.requestId, 512) ?? '', decisionOf(message.decision));
      return {};
    },
    question(message) {
      const answers = message.answers === null ? null : Array.isArray(message.answers?.answers) ? message.answers : undefined;
      if (answers === undefined) throw bad('answers must be { answers: [...] } or null');
      hub.answerQuestion(agentString(message.key, 1024) ?? '', agentString(message.requestId, 512) ?? '', answers);
      return {};
    },
    model(message) {
      const model = agentString(message.model, 256);
      if (!model) throw bad('model is required');
      return hub.setModel(agentString(message.key, 1024) ?? '', model);
    },
    async mode(message) {
      const mode = agentString(message.mode, 256);
      if (!mode) throw bad('mode is required');
      await hub.setMode(agentString(message.key, 1024) ?? '', mode);
      return {};
    },
    async effort(message) {
      const effort = message.effort === null ? null : agentString(message.effort, 256);
      if (effort === undefined || effort === '') throw bad('effort must be a level id or null');
      return (await hub.setEffort(agentString(message.key, 1024) ?? '', effort)) ?? {};
    },
    async compact(message) {
      await hub.compact(agentString(message.key, 1024) ?? '');
      return {};
    },
    async init(message) {
      await hub.init(agentString(message.key, 1024) ?? '');
      return {};
    },
    async context(message) {
      return hub.contextUsage(agentString(message.key, 1024) ?? '');
    },
    async 'task-stop'(message) {
      return { stopped: await hub.stopTask(agentString(message.key, 1024) ?? '', taskIdOf(message)) };
    },
    async 'task-output'(message) {
      return { text: await hub.taskOutput(agentString(message.key, 1024) ?? '', taskIdOf(message)) };
    },
    async account(message) {
      return hub.account(agentString(message.key, 1024) ?? '');
    },
    async commands(message) {
      return { commands: await hub.commands(agentString(message.key, 1024) ?? '') };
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
