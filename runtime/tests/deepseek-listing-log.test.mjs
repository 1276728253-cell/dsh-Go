// An unchanged listing refresh remains fresh without repeating its success diagnostic.
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
assert.ok(prefix, 'Set DSH_PREFIX to an actual runtime prefix');
const { ModelListingCache, parseModelListing } = await import(pathToFileURL(join(
  resolve(prefix), 'node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js')));
const listing = (...ids) => parseModelListing({ data: ids.map(id => ({ id })) });

function fixture(t) {
  const settings = { url: 'https://listing.example.invalid/models', maxAgeMs: 600000, timeoutMs: 10000 };
  const info = [], warn = [], changed = [];
  let now = 0, loads = 0, next;
  const cache = new ModelListingCache({
    settings: () => settings,
    credential: async () => ({ 'x-api-key': 'listing-fixture' }),
    load: async () => { loads++; return next(); },
    now: () => now,
    info: message => info.push(message),
    warn: message => warn.push(message),
    changed: () => changed.push(cache.current().listing),
  });
  t.after(() => cache.dispose());
  return {
    cache, info, warn, changed,
    get loads() { return loads; },
    async read(value, { fail = false, advance = settings.maxAgeMs } = {}) {
      now += advance;
      next = () => {
        if (fail) throw value;
        return value;
      };
      await cache.view(settings);
      // Drain the admitted asynchronous load without advancing the refresh timer.
      await setImmediate();
    },
  };
}

test('an identical successful refresh stays quiet and renews the cached age', async t => {
  const f = fixture(t);
  await f.read(listing('model-a'));
  const identical = listing('model-a');
  await f.read(identical);
  await f.read(listing('not-yet-requested'), { advance: 1 });

  assert.equal(f.loads, 2, 'the identical success renewed freshness');
  assert.deepEqual(f.cache.current().listing, identical);
  assert.equal(f.changed.length, 1);
  assert.deepEqual(f.warn, []);
  assert.deepEqual(f.info, [
    'model listing from https://listing.example.invalid/models loaded 1 model(s), skipped 0 row(s)',
  ]);
});

test('unchanged recovery still resets the failing streak before the next failure', async t => {
  const f = fixture(t);
  const original = listing('model-a');
  await f.read(original);
  await f.read(new Error('first outage'), { fail: true });
  await f.read(new Error('same outage'), { fail: true });
  await f.read(listing('model-a'));
  await f.read(new Error('later outage'), { fail: true });

  assert.equal(f.loads, 5);
  assert.deepEqual(f.cache.current().listing, original);
  assert.equal(f.changed.length, 1);
  assert.deepEqual(f.warn, [
    'model listing from https://listing.example.invalid/models failed (Error: first outage); keeping the previous catalog',
    'model listing from https://listing.example.invalid/models failed (Error: later outage); keeping the previous catalog',
  ]);
  assert.equal(f.info.length, 1, 'recovery to the same listing is quiet');
});

test('the first listing and a changed listing each keep their success diagnostic', async t => {
  const f = fixture(t);
  await f.read(listing('model-a'));
  const updated = listing('model-a', 'model-b');
  await f.read(updated);

  assert.equal(f.loads, 2);
  assert.deepEqual(f.cache.current().listing, updated);
  assert.equal(f.changed.length, 2);
  assert.deepEqual(f.warn, []);
  assert.deepEqual(f.info, [
    'model listing from https://listing.example.invalid/models loaded 1 model(s), skipped 0 row(s)',
    'model listing from https://listing.example.invalid/models loaded 2 model(s), skipped 0 row(s)',
  ]);
});
