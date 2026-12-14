// Live external-agent sessions on this host (Claude Code, Codex, ACP agents).
//
// A session belongs to the host, not to an App connection: it keeps running
// when the phone disconnects, and a reconnecting client attaches to the same
// one and receives its event log. Every session's events are kept as one log
// (the backend's history seed, then live events); stream deltas and live tool
// output are dropped from it once their message or result settles, so a
// reattach replays settled facts plus whatever is still streaming.
//
// Nothing here retries: a submission the backend refused is reported as
// refused, and an input whose delivery is unknown is never sent again.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { installClaudeSdk, useInstalledClaudeSdk } from './claude-sdk.js';

const VENDOR = new URL('../vendor/agent-backends/agent-backends.mjs', import.meta.url);
const DETECT_TTL_MS = 30_000;
const DETECT_TIMEOUT_MS = 20_000;
const MAX_LOG = 20_000;

export class AgentError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const withTimeout = (promise, ms, fallback) => {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })])
    .finally(() => clearTimeout(timer));
};

const kindOf = id => (id.startsWith('acp:') ? 'acp' : 'native');

export class AgentHub {
  #dataRoot;
  #logger;
  #appVersion;
  #maxLive;
  #idleMs;
  #module;
  #detected = new Map();
  #live = new Map();
  #installing;
  #reaper;
  #load;
  #disposed = false;

  constructor({ dataRoot, logger, appVersion, maxLive = 4, idleMs = 30 * 60_000, load } = {}) {
    this.#dataRoot = dataRoot;
    this.#logger = logger;
    this.#appVersion = appVersion;
    this.#maxLive = maxLive;
    this.#idleMs = idleMs;
    this.#load = load ?? (() => import(VENDOR.href));
    this.#reaper = setInterval(() => this.#reap(), 60_000);
    this.#reaper.unref?.();
  }

  async #backends() {
    this.#module ??= this.#load().then(module => {
      useInstalledClaudeSdk(module, this.#dataRoot);
      const backends = [module.claudeBackend, module.codexBackend, ...module.ACP_PRESETS.map(spec => module.createAcpBackend(spec))];
      return { module, backends: new Map(backends.map(backend => [backend.id, backend])) };
    }).catch(error => {
      this.#module = undefined;
      throw error;
    });
    return this.#module;
  }

  #host(backendId, cwd, locale) {
    const logger = this.#logger;
    return {
      cwd,
      dataDir: join(this.#dataRoot, 'backends', backendId.replace(/[^A-Za-z0-9._-]/g, '-')),
      appVersion: this.#appVersion,
      locale: () => (locale === 'en' ? 'en' : 'zh'),
      debug: message => logger?.debug?.(`agents: ${message}`),
      warn: message => logger?.warn?.(`agents: ${message}`),
      stderr: line => logger?.debug?.(`agents[${backendId}]: ${line}`),
    };
  }

  /** Every backend with what detection found on this host. */
  async list({ locale, refresh = false, cwd = process.cwd() } = {}) {
    const { module, backends } = await this.#backends();
    const rows = await Promise.all([...backends.values()].map(async backend => {
      const cached = this.#detected.get(backend.id);
      let detection = !refresh && cached && Date.now() - cached.at < DETECT_TTL_MS ? cached.detection : undefined;
      if (detection === undefined) {
        detection = await withTimeout(
          backend.detect(this.#host(backend.id, cwd, locale)).catch(() => ({ installed: false })),
          DETECT_TIMEOUT_MS,
          { installed: false, hint: 'detection timed out' },
        );
        this.#detected.set(backend.id, { at: Date.now(), detection });
      }
      return {
        id: backend.id,
        label: backend.descriptor.label,
        kind: kindOf(backend.id),
        ...detection,
        ...(backend.id === 'claude' && !detection.installed ? { install: { kind: 'claude-sdk', version: module.CLAUDE_SDK_VERSION } } : {}),
        resumable: backend.catalog !== undefined || kindOf(backend.id) === 'acp',
      };
    }));
    return rows;
  }

  /** Install a backend's missing host component (only the Claude SDK today). */
  async install(backendId) {
    if (backendId !== 'claude') throw new AgentError('unsupported', `${backendId} has nothing to install`);
    const { module } = await this.#backends();
    this.#installing ??= installClaudeSdk(this.#dataRoot, module.CLAUDE_SDK_VERSION).finally(() => { this.#installing = undefined; });
    const result = await this.#installing;
    if (result.ok) {
      useInstalledClaudeSdk(module, this.#dataRoot);
      this.#detected.delete('claude');
    }
    return result;
  }

  /** The backend's own session catalog (resume picker), when it has one. */
  async sessions(backendId, { cwd, locale } = {}) {
    const backend = (await this.#backends()).backends.get(backendId);
    if (backend === undefined) throw new AgentError('unknown-backend', `unknown backend ${backendId}`);
    if (backend.catalog === undefined) return [];
    const rows = await backend.catalog.list(cwd ? { cwd } : { allProjects: true });
    return rows.map(row => ({
      id: row.id,
      title: row.title?.text ?? '',
      cwd: row.cwd,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      model: row.model,
    }));
  }

  /** Open a session (or find the live one) and return its key; attach to receive its events. */
  async start({ backendId, target, locale }) {
    if (this.#disposed) throw new AgentError('disposed', 'agent hub is closed');
    const backend = (await this.#backends()).backends.get(backendId);
    if (backend === undefined) throw new AgentError('unknown-backend', `unknown backend ${backendId}`);
    if (target.kind === 'resume' && this.#live.has(`${backendId}/${target.sessionId}`)) return `${backendId}/${target.sessionId}`;
    this.#makeRoom();
    const cwd = target.kind === 'create' ? target.cwd : target.cwd ?? process.cwd();
    const session = await backend.open(target, this.#host(backendId, cwd, locale));
    const key = `${backendId}/${session.ref.sessionId}`;
    if (this.#live.has(key)) {
      // Two clients resumed the same session at once: keep the first.
      await session.dispose().catch(() => {});
      return key;
    }
    const live = { key, backendId, session, instanceId: randomUUID(), turnToken: 0, activeTurn: null, openTurns: new Map(),
      cancellation: undefined, log: [], clients: new Set(), lastActive: Date.now() };
    this.#live.set(key, live);
    // Read history and subscribe in one tick: nothing falls between them.
    const history = await session.history();
    this.#updateTurns(live, history);
    live.log.push(...history);
    live.unsubscribe = session.subscribe(batch => this.#receive(live, batch));
    return key;
  }

  /** Attach to a live session: its log so far, then every later batch. */
  attach(key, listener) {
    const live = this.#require(key);
    live.clients.add(listener);
    live.lastActive = Date.now();
    return { key, events: [...live.log], ...this.#describe(live), detach: () => { live.clients.delete(listener); live.lastActive = Date.now(); } };
  }

  async capabilities(key) {
    const { capabilities } = this.#require(key).session;
    return {
      permissions: capabilities.permissions !== undefined,
      questions: capabilities.questions !== undefined,
      images: capabilities.images?.limits ?? null,
      models: capabilities.models === undefined ? null : {
        current: capabilities.models.current().model,
        options: await capabilities.models.list().catch(() => []),
      },
      modes: capabilities.modes === undefined ? null : { current: capabilities.modes.current(), options: capabilities.modes.list() },
      effort: capabilities.effort === undefined ? null : { current: capabilities.effort.current() ?? null, options: capabilities.effort.levels() },
    };
  }

  /** Live sessions, newest activity first. */
  liveSessions() {
    return [...this.#live.values()]
      .sort((a, b) => b.lastActive - a.lastActive)
      .map(live => ({ key: live.key, ...this.#describe(live) }));
  }

  async submit(key, input, placement = 'turn') {
    const live = this.#require(key);
    live.lastActive = Date.now();
    // This is the final bridge boundary before handing a new input to the adapter.
    if (live.cancellation) return { accepted: false, dropped: true, reason: 'a cancellation is still unsettled for this session' };
    return live.session.submit({ text: input.text, clientMessageId: input.clientMessageId }, placement);
  }

  cancel(key, cause = 'user', target) {
    const live = this.#require(key);
    if (!target && (live.activeTurn || ['running', 'requires-action'].includes(live.session.status))) {
      throw new AgentError('cancel-target-required', 'cancel requires the observed instanceId and turnToken');
    }
    const current = this.#cancelTargetMatches(live, target);
    if (current && live.cancellation) {
      const previous = live.cancellation;
      if (previous.target.turnToken !== target.turnToken) {
        throw new AgentError('cancel-pending', 'a previous cancellation is still unsettled');
      }
      if (previous.cause !== cause) throw new AgentError('cancel-conflict', 'this target already has a cancellation with another cause');
      return previous.promise;
    }
    const record = { cancelId: randomUUID(), target: target ? { ...target } : null, cause,
      turn: current ? live.activeTurn.turn : undefined,
      turnState: current ? live.openTurns.get(live.activeTurn.turn) : undefined, ended: false, receipt: undefined };
    const request = { type: 'turn.cancel.request', cancelId: record.cancelId, target: record.target, cause, turn: record.turn, time: Date.now() };
    if (!current) {
      this.#publish(live, [request]);
      return Promise.resolve(this.#finishCancel(live, record, { outcome: 'skipped', reason: 'target-no-longer-active' }));
    }
    // Reserve before notifying observers or yielding. Recheck at the actual
    // adapter boundary, since the original turn may finish meanwhile.
    record.promise = Promise.resolve().then(async () => {
      if (!this.#cancelTargetMatches(live, record.target)) {
        return this.#finishCancel(live, record, { outcome: 'skipped', reason: 'target-no-longer-active' });
      }
      let receipt;
      try {
        receipt = await live.session.cancel(cause);
      } catch {
        receipt = { outcome: 'unknown', error: { code: 'cancel-result-unknown', message: 'the backend did not return a cancellation receipt' } };
      }
      return this.#finishCancel(live, record, receipt);
    });
    live.cancellation = record;
    this.#publish(live, [request]);
    return record.promise;
  }

  #cancelTargetMatches(live, target) {
    return this.#live.get(live.key) === live && target?.instanceId === live.instanceId
      && live.activeTurn !== null && target.turnToken === live.activeTurn.turnToken;
  }

  #finishCancel(live, record, receipt) {
    const result = { ...receipt, cancelId: record.cancelId, target: record.target };
    record.receipt = result;
    if (live.cancellation === record && (result.outcome === 'skipped'
      || (result.outcome === 'confirmed' && record.ended && !record.turnState?.ambiguous))) {
      live.cancellation = undefined;
    }
    this.#publish(live, [{ ...result, type: 'turn.cancel.receipt', time: Date.now() }]);
    return result;
  }

  respondPermission(key, requestId, decision) {
    const permissions = this.#require(key).session.capabilities.permissions;
    if (permissions === undefined) throw new AgentError('unsupported', 'this session has no permission prompts');
    permissions.respond(requestId, decision);
  }

  answerQuestion(key, requestId, answers) {
    const questions = this.#require(key).session.capabilities.questions;
    if (questions === undefined) throw new AgentError('unsupported', 'this session has no questions');
    if (answers === null) questions.cancel(requestId);
    else questions.respond(requestId, answers);
  }

  async setModel(key, model) {
    const models = this.#require(key).session.capabilities.models;
    if (models === undefined) throw new AgentError('unsupported', 'this session cannot switch models');
    return models.set({ model });
  }

  async setMode(key, mode) {
    const modes = this.#require(key).session.capabilities.modes;
    if (modes === undefined) throw new AgentError('unsupported', 'this session has no modes');
    await modes.set(mode);
  }

  async close(key) {
    const live = this.#live.get(key);
    if (live === undefined) return;
    this.#live.delete(key);
    live.unsubscribe?.();
    for (const client of live.clients) client({ op: 'closed', key, reason: 'closed' });
    await live.session.dispose().catch(() => {});
  }

  async dispose() {
    this.#disposed = true;
    clearInterval(this.#reaper);
    await Promise.all([...this.#live.keys()].map(key => this.close(key)));
    const loaded = await this.#module?.catch(() => undefined);
    loaded?.module.closeAllCodexHubs?.();
  }

  #describe(live) {
    const ready = live.log.find(event => event.type === 'session.ready');
    let title;
    for (const event of live.log) if (event.type === 'session.title') title = event.title;
    return {
      backendId: live.backendId,
      sessionId: live.session.ref.sessionId,
      instanceId: live.instanceId,
      activeTurn: live.activeTurn ? { ...live.activeTurn } : null,
      cwd: live.session.cwd,
      status: live.session.status,
      model: ready?.model ?? null,
      title: title ?? null,
    };
  }

  #updateTurns(live, batch) {
    for (const event of batch) {
      if (event.type === 'turn.start') {
        const previous = live.openTurns.get(event.turn);
        // An unclosed number may now name multiple generations. Keep that
        // ambiguity independently of activeTurn, including in a reserved cancel.
        if (previous) previous.ambiguous = true;
        live.activeTurn = { turn: event.turn, turnToken: ++live.turnToken };
        live.openTurns.set(event.turn, { turnToken: live.turnToken, ambiguous: previous !== undefined });
      } else if (event.type === 'turn.end') {
        const ended = live.openTurns.get(event.turn);
        // No later same-number end can disambiguate overlapping generations.
        // Retain the marker until this live instance is retired.
        if (!ended || ended.ambiguous) continue;
        live.openTurns.delete(event.turn);
        const active = live.activeTurn, cancellation = live.cancellation;
        if (active?.turnToken === ended.turnToken) live.activeTurn = null;
        if (cancellation?.target.turnToken === ended.turnToken && !cancellation.turnState?.ambiguous) {
          cancellation.ended = true;
          if (cancellation.receipt?.outcome === 'confirmed') live.cancellation = undefined;
        }
      }
    }
  }

  #receive(live, batch) {
    if (this.#live.get(live.key) !== live) return;
    this.#updateTurns(live, batch);
    this.#publish(live, batch);
    if (live.session.status === 'disposed') {
      this.#live.delete(live.key);
      live.unsubscribe?.();
      for (const client of live.clients) client({ op: 'closed', key: live.key, reason: 'ended' });
    }
  }

  #publish(live, batch) {
    live.lastActive = Date.now();
    for (const event of batch) {
      if (event.type === 'assistant.attempt.end') {
        live.log = live.log.filter(e => !(e.type === 'assistant.delta' && e.attemptId === event.attemptId));
      } else if (event.type === 'tool.result') {
        live.log = live.log.filter(e => !(e.type === 'tool.output' && e.callId === event.callId));
      }
      live.log.push(event);
    }
    if (live.log.length > MAX_LOG) live.log.splice(0, live.log.length - MAX_LOG);
    // Late receipts remain attached to their old instance's log, never its replacement.
    if (this.#live.get(live.key) !== live) return;
    const message = { op: 'events', key: live.key, instanceId: live.instanceId,
      activeTurn: live.activeTurn ? { ...live.activeTurn } : null, events: batch };
    for (const client of live.clients) client(message);
  }

  #require(key) {
    const live = this.#live.get(key);
    if (live === undefined) throw new AgentError('not-live', 'this session is no longer running on the host');
    return live;
  }

  #idle(live) {
    return live.clients.size === 0 && (live.session.status === 'idle' || live.session.status === 'disposed');
  }

  /** Make room for one more process: close the longest-idle unattached session. */
  #makeRoom() {
    if (this.#live.size < this.#maxLive) return;
    const victim = [...this.#live.values()].filter(live => this.#idle(live)).sort((a, b) => a.lastActive - b.lastActive)[0];
    if (victim === undefined) throw new AgentError('too-many-sessions', `at most ${this.#maxLive} agent sessions can run on this host at once`);
    void this.close(victim.key);
  }

  #reap() {
    const cutoff = Date.now() - this.#idleMs;
    for (const live of this.#live.values()) if (this.#idle(live) && live.lastActive < cutoff) void this.close(live.key);
  }
}
