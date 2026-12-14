// Published controller initialization and the bundled deletion seam over temporary
// session logs. Cordis delivery is real; storage, leases and lifecycle hooks are fixtures.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createDeletionSeam } from '../session-deletion/core.mjs';

const prefixArg = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
const options = { skip: !prefixArg && 'requires DSH_TEST_PREFIX or DSH_PREFIX' };
let Context, Service, SessionController;

before(async () => {
  if (!prefixArg) return;
  const load = name => import(pathToFileURL(resolve(prefixArg, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
  ({ Context, Service } = await load('cordis'));
  ({ SessionController } = await load('dsh-api-session-controller'));
});

async function openController(t, { hot = false, child = false, failAt } = {}) {
  const context = new Context();
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-notice-'));
  t.after(async () => {
    await context.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const first = [], second = [], warnings = [], leases = new Set();
  context.on('api-session/removed', (...args) => first.push(args));
  context.on('api-session/removed', (...args) => second.push(args));
  const id = 'session-root';
  const headers = [{ id }];
  if (child) headers.push({ id: 'session-child', origin: 'subagent', parentSession: id });
  const live = new Map(hot ? headers.map(header => [header.id, { id: header.id, header }]) : []);
  const sessions = { get: id => live.get(id), list: () => [...live.values()] };
  const directory = id => join(root, 'project', id);
  for (const header of headers) {
    await mkdir(directory(header.id), { recursive: true });
    await writeFile(join(directory(header.id), 'session.jsonl'), '{}\n');
  }
  const fault = new Error('fixture operation failed');
  let seam;
  const backend = {
    root,
    ctx: {
      get: name => name === 'sessions' ? sessions : undefined,
      emit: context.emit.bind(context),
      logger: { warn: (...args) => warnings.push(args) },
    },
    tracker: { writers: new Map(), claimWrite() {}, releaseClaim() {} },
    coldLogMemo: new Map(), migrationPreparations: new Map(),
    async list() { return headers.filter(header => !seam.deleted(header.id)).map(header => ({ header })); },
    async findLog(id) { return { currentPath: join(directory(id), 'session.jsonl') }; },
    async readGenerationHeader(_record, id) { return { header: headers.find(header => header.id === id) }; },
    async requireStoredLog() { return { events: [] }; },
  };
  seam = backend.dshGoDeletion = createDeletionSeam(backend, {
    async acquire(dir, owner) {
      await mkdir(dir, { recursive: true });
      assert.equal(leases.has(dir), false);
      leases.add(dir);
      return { async release() {
        leases.delete(dir);
        if (failAt === 'release' && owner === 'dsh-go-deletion') throw fault;
      } };
    },
    parseGeneration: name => name === 'session.jsonl' ? {} : undefined,
    notFound: id => Object.assign(new Error(id), { code: 'not-found' }),
  });
  let owner;
  const fork = context.plugin(async function controllerFixture(ctx) {
    owner = ctx;
    const controller = Object.create(SessionController.prototype);
    Object.defineProperty(controller, 'ctx', { value: {
      on: ctx.on.bind(ctx), emit: ctx.emit.bind(ctx), effect: ctx.effect.bind(ctx), fiber: ctx.fiber,
      get: name => name === 'sessionPersistence' ? backend : undefined,
      plugin() {},
      typert: { resources: { register() {} }, lookups: { configure() {} }, contexts: { configureHost() {} } },
      fileUploads: { registerAgentResolver: () => () => {} },
      sessionProjections: { async register() { return {}; }, onEventChanged: () => () => {} },
      sessions,
    } });
    controller.listWorkSliceMs = 6;
    controller.promotions = new Set();
    await controller[Service.init]();
  });
  await fork.await();
  return {
    id, first, second, seam, fault, warnings, leases,
    emit: context.emit.bind(context), on: context.on.bind(context),
    retire: () => owner.fiber.dispose(),
    async delete() {
      await seam.delete(id, {
        async dispose(id) {
          const session = live.get(id);
          if (session) {
            live.delete(id);
            context.emit('session/disposed', session);
          }
          if (failAt === 'dispose') throw fault;
        },
        async cleanup(sessionId) {
          if (failAt === 'cleanup' && sessionId === id) throw fault;
        },
      });
    },
  };
}

test('cold deletion success notifies both observers once after releasing all fences', options, async t => {
  const h = await openController(t);
  const deliveryState = [];
  h.on('api-session/removed', () => {
    deliveryState.push([h.seam.pending.size, h.leases.size]);
  });
  await h.delete();
  assert.deepEqual(h.first, [[h.id]]);
  assert.deepEqual(h.second, [[h.id]]);
  assert.deepEqual(deliveryState, [[0, 0]]);
  assert.equal(h.seam.deleted(h.id), true);
});

test('hot tree deletion sends one completion for each member without disposal duplicates', options, async t => {
  const h = await openController(t, { hot: true, child: true });
  await h.delete();
  assert.deepEqual(h.first, [['session-child'], [h.id]]);
  assert.deepEqual(h.second, h.first);
});

for (const failAt of ['dispose', 'cleanup', 'release']) {
  const hot = failAt !== 'cleanup';
  test(`${hot ? 'hot' : 'cold'} ${failAt} failure sends no removal notification for any tree member`, options, async t => {
    const h = await openController(t, { hot, child: true, failAt });
    await assert.rejects(h.delete(), error => error === h.fault);
    assert.deepEqual(h.first, []);
    assert.deepEqual(h.second, []);
    assert.equal(h.seam.pending.size, 0);
    assert.equal(h.leases.size, 0);
  });
}

test('an ordinary disposal still notifies the session list', options, async t => {
  const h = await openController(t);
  h.emit('session/disposed', { id: 'ordinary-session' });
  assert.deepEqual(h.first, [['ordinary-session']]);
  assert.deepEqual(h.second, h.first);
});

test('retiring the controller removes both lifecycle notification listeners', options, async t => {
  const h = await openController(t);
  await h.retire();
  h.emit('session/disposed', { id: 'retired-session' });
  await h.delete();
  assert.deepEqual(h.first, []);
  assert.deepEqual(h.second, []);
});

test('a removal observer failure does not turn committed deletion into a failed request', options, async t => {
  const h = await openController(t, { child: true });
  h.on('api-session/removed', () => { throw new Error('observer unavailable'); });
  await h.delete();
  assert.deepEqual(h.first, [['session-child'], [h.id]]);
  assert.deepEqual(h.second, h.first);
  assert.equal(h.warnings.length, 2);
});
