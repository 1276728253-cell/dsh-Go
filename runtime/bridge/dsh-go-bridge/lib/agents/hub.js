// Live external-agent sessions on this host (Claude Code, Codex, ACP agents).
//
// A session belongs to the host, not to an App connection: it keeps running
// when the phone disconnects, and a reconnecting client attaches to the same
// one and receives its event log. Every session's events are kept as one log
// (the backend's history seed, then live events); stream deltas and live tool
// output are dropped from it once their message or result settles, so a
// reattach replays settled facts plus whatever is still streaming.
//
// Events leave the hub as JSON, so an image ref in an event becomes a
// descriptor ({id, width, height, mediaType?, name?}); the ref itself stays
// here (the newest MAX_IMAGES per session) for the image route to read.
//
// Nothing here retries: a submission the backend refused is reported as
// refused, and an input whose delivery is unknown is never sent again.
import { join } from 'node:path';
import { installClaudeSdk, useInstalledClaudeSdk } from './claude-sdk.js';
import { AgentError } from './errors.js';
import { imageLimits } from './image-input.js';
import { SessionImageInputs } from './input-images.js';

export { AgentError } from './errors.js';

const VENDOR = new URL('../vendor/agent-backends/agent-backends.mjs', import.meta.url);
const DETECT_TTL_MS = 30_000;
const DETECT_TIMEOUT_MS = 20_000;
const MAX_LOG = 20_000;
const MAX_IMAGES = 200;
const IMAGE_EVENTS = new Set(['user.message', 'assistant.message', 'tool.result']);
// Capabilities the App only needs to know exist.
const FLAGS = ['permissions', 'questions', 'compact', 'init', 'context', 'tasks', 'account', 'fork', 'rewind'];

const withTimeout = (promise, ms, fallback) => {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })])
    .finally(() => clearTimeout(timer));
};

const kindOf = id => (id.startsWith('acp:') ? 'acp' : 'native');
const optional = (name, value) => (value === undefined ? {} : { [name]: value });
const levelOf = level => ({ id: level.id, label: level.label, ...optional('description', level.description) });
const commandOf = command => ({ name: command.name, ...optional('description', command.description), ...optional('argumentHint', command.argumentHint) });
const imageOf = ref => ({ id: ref.id, width: ref.width, height: ref.height, ...optional('mediaType', ref.mediaType), ...optional('name', ref.name) });
const commandsOf = async capabilities => (capabilities.commands === undefined ? [] : (await capabilities.commands.list().catch(() => [])).map(commandOf));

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
  #disposals = new Set();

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
    const live = { key, backendId, session, log: [], images: new Map(), inputs: new SessionImageInputs(),
      clients: new Set(), lastActive: Date.now() };
    this.#live.set(key, live);
    // Read history and subscribe in one tick: nothing falls between them.
    live.log.push(...(await session.history()).map(event => this.#relay(live, event)));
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
      ...Object.fromEntries(FLAGS.map(name => [name, capabilities[name] !== undefined])),
      images: imageLimits(capabilities.images?.limits),
      models: capabilities.models === undefined ? null : {
        current: capabilities.models.current().model,
        options: await capabilities.models.list().catch(() => []),
      },
      modes: capabilities.modes === undefined ? null : { current: capabilities.modes.current(), options: capabilities.modes.list() },
      effort: capabilities.effort === undefined ? null : { current: capabilities.effort.current() ?? null, levels: capabilities.effort.levels().map(levelOf) },
      commands: await commandsOf(capabilities),
    };
  }

  /** A remembered image of a live session (see the header). */
  image(key, id) {
    const ref = this.#require(key).images.get(id);
    if (ref === undefined) throw new AgentError('not-found', 'no such image in this session');
    return ref;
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
    let staged;
    if (input.images !== undefined) {
      staged = await live.inputs.stage(input.images, live.session.capabilities.images?.limits);
      if (this.#live.get(key) !== live) {
        await staged?.release();
        throw new AgentError('not-live', 'this session is no longer running on the host');
      }
    }
    if (staged) live.inputs.rememberInput(input.clientMessageId, staged.images);
    const receipt = await live.session.submit({ text: input.text, clientMessageId: input.clientMessageId,
      ...(staged ? { images: staged.images } : {}) }, placement);
    // Queued and unknown deliveries may still read their files. Only a known
    // refusal releases them here; no delivery is retried.
    if (staged && receipt.accepted === false) {
      live.inputs.forgetInput(input.clientMessageId);
      await staged.release();
    }
    return receipt;
  }

  cancel(key, cause = 'user') {
    return this.#require(key).session.cancel(cause);
  }

  respondPermission(key, requestId, decision) {
    this.#capability(key, 'permissions', 'has no permission prompts').respond(requestId, decision);
  }

  answerQuestion(key, requestId, answers) {
    const questions = this.#capability(key, 'questions', 'has no questions');
    if (answers === null) questions.cancel(requestId);
    else questions.respond(requestId, answers);
  }

  async setModel(key, model) {
    return this.#capability(key, 'models', 'cannot switch models').set({ model });
  }

  async setMode(key, mode) {
    await this.#capability(key, 'modes', 'has no modes').set(mode);
  }

  async setEffort(key, effort) {
    return this.#capability(key, 'effort', 'has no effort levels').set(effort);
  }

  async compact(key) {
    await this.#capability(key, 'compact', 'cannot compact').run();
  }

  async init(key) {
    await this.#capability(key, 'init', 'cannot initialize project instructions').run();
  }

  async contextUsage(key) {
    return this.#capability(key, 'context', 'does not report context usage').usage('summary');
  }

  async stopTask(key, taskId) {
    return this.#capability(key, 'tasks', 'has no background tasks').stop(taskId);
  }

  async taskOutput(key, taskId) {
    return (await this.#capability(key, 'tasks', 'has no background tasks').readOutput?.(taskId)) ?? null;
  }

  async account(key) {
    return this.#capability(key, 'account', 'does not report its account').info();
  }

  async commands(key) {
    return commandsOf(this.#require(key).session.capabilities);
  }

  async close(key) {
    const live = this.#live.get(key);
    if (live === undefined) return;
    this.#live.delete(key);
    const disposal = this.#disposeLive(live, true);
    live.unsubscribe?.();
    for (const client of live.clients) client({ op: 'closed', key, reason: 'closed' });
    await disposal;
  }

  async dispose() {
    this.#disposed = true;
    clearInterval(this.#reaper);
    await Promise.all([...this.#live.keys()].map(key => this.close(key)));
    await Promise.all([...this.#disposals]);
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
      cwd: live.session.cwd,
      status: live.session.status,
      model: ready?.model ?? null,
      title: title ?? null,
    };
  }

  #receive(live, batch) {
    live.lastActive = Date.now();
    const events = batch.map(event => this.#relay(live, event));
    for (const event of events) {
      if (event.type === 'assistant.attempt.end') {
        live.log = live.log.filter(e => !(e.type === 'assistant.delta' && e.attemptId === event.attemptId));
      } else if (event.type === 'tool.result') {
        live.log = live.log.filter(e => !(e.type === 'tool.output' && e.callId === event.callId));
      }
      live.log.push(event);
    }
    if (live.log.length > MAX_LOG) live.log.splice(0, live.log.length - MAX_LOG);
    for (const client of live.clients) client({ op: 'events', key: live.key, events });
    if (live.session.status === 'disposed') {
      this.#live.delete(live.key);
      void this.#disposeLive(live, false);
      live.unsubscribe?.();
      for (const client of live.clients) client({ op: 'closed', key: live.key, reason: 'ended' });
    }
  }

  /** The event as JSON can carry it: image refs become descriptors, the refs are remembered. */
  #relay(live, event) {
    event = live.inputs.withInputImages(event);
    if (!IMAGE_EVENTS.has(event.type) || !event.images?.length) return event;
    return {
      ...event,
      images: event.images.map(ref => {
        live.images.delete(ref.id);
        live.images.set(ref.id, ref);
        if (live.images.size > MAX_IMAGES) live.images.delete(live.images.keys().next().value);
        return imageOf(ref);
      }),
    };
  }

  #disposeLive(live, disposeBackend) {
    // Register the entire close before the backend or client callbacks run:
    // shutdown must see a close that has already left the live map.
    const disposal = Promise.resolve().then(async () => {
      if (disposeBackend) await live.session.dispose().catch(() => {});
      await live.inputs.dispose();
    });
    this.#disposals.add(disposal);
    disposal.then(() => this.#disposals.delete(disposal), error => {
      this.#disposals.delete(disposal);
      this.#logger?.warn?.(`agents: image input cleanup failed (${error?.code ?? 'unknown'})`);
    });
    return disposal;
  }

  #require(key) {
    const live = this.#live.get(key);
    if (live === undefined) throw new AgentError('not-live', 'this session is no longer running on the host');
    return live;
  }

  #capability(key, name, lacks) {
    const capability = this.#require(key).session.capabilities[name];
    if (capability === undefined) throw new AgentError('unsupported', `this session ${lacks}`);
    return capability;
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
