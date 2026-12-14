// Exercise the published controller initializer and Cordis event ownership.
// Other initializer registrations are fixtures; no Host, transport or deletion runs.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const prefixArg = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
const options = { skip: !prefixArg && 'requires DSH_TEST_PREFIX or DSH_PREFIX' };
let Context, Service, SessionController;

before(async () => {
  if (!prefixArg) return;
  const load = name => import(pathToFileURL(resolve(prefixArg, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
  ({ Context, Service } = await load('cordis'));
  ({ SessionController } = await load('dsh-api-session-controller'));
});

async function openController(t) {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const first = [], second = [];
  root.on('api-session/removed', (...args) => first.push(args));
  root.on('api-session/removed', (...args) => second.push(args));
  let owner, sessionReads = 0;

  // Keep the real initializer, helper constructors, event bus and listener lifetime.
  // Resource/projection registration and subsidiary plugin installation are outside
  // this notification contract and do not start their services here.
  const fork = root.plugin(async function controllerFixture(context) {
    owner = context;
    const ctx = {
      on: context.on.bind(context),
      emit: context.emit.bind(context),
      effect: context.effect.bind(context),
      fiber: context.fiber,
      plugin() {},
      typert: {
        resources: { register() {} },
        lookups: { configure() {} },
        contexts: { configureHost() {} },
      },
      fileUploads: { registerAgentResolver: () => () => {} },
      sessionProjections: {
        async register() { return {}; },
        onEventChanged: () => () => {},
      },
      sessions: { get() { sessionReads++; return undefined; } },
    };
    const controller = Object.create(SessionController.prototype);
    Object.defineProperty(controller, 'ctx', { value: ctx });
    controller.listWorkSliceMs = 6;
    controller.promotions = new Set();
    await controller[Service.init]();
  });
  await fork.await();
  return {
    emit: root.emit.bind(root), first, second,
    get sessionReads() { return sessionReads; },
    retire: () => owner.fiber.dispose(),
  };
}

test('cold deletion completion reaches both removal observers without resolving a Session', options, async t => {
  const h = await openController(t);
  const ids = ['session-cold-child', 'session-cold-root'];
  assert.deepEqual(h.first, []);
  for (const id of ids) h.emit('dsh-go/session-deleted', id);
  const expected = ids.map(id => [id]);
  assert.deepEqual(h.first, expected);
  assert.deepEqual(h.second, expected);
  assert.equal(h.sessionReads, 0);
});

test('hot disposal retains its notification and completion uses the same removal payload', options, async t => {
  const h = await openController(t);
  const id = 'session-hot';
  h.emit('session/disposed', { id });
  assert.deepEqual(h.first, [[id]]);
  h.emit('dsh-go/session-deleted', id);
  // These are two lifecycle facts; list consumers retain their existing semantics.
  assert.deepEqual(h.first, [[id], [id]]);
  assert.deepEqual(h.second, [[id], [id]]);
});

test('retiring the controller removes both lifecycle notification listeners', options, async t => {
  const h = await openController(t);
  h.emit('session/disposed', { id: 'session-before-retire' });
  assert.deepEqual(h.first, [['session-before-retire']]);
  await h.retire();
  h.emit('session/disposed', { id: 'session-after-retire' });
  h.emit('dsh-go/session-deleted', 'session-after-retire');
  assert.deepEqual(h.first, [['session-before-retire']]);
  assert.deepEqual(h.second, [['session-before-retire']]);
});
