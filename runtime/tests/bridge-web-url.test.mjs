// Exercise the actual served-page injection in Node VM realms. Cordis and the
// WebServer lifetime are modeled; this does not run a browser or a DSH Host.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import vm from 'node:vm';
import {apply} from '../bridge/dsh-go-bridge/lib/index.js';

function bridge(t) {
  const taps = new Set(), stops = [];
  const ctx = {
    webServer: {
      tapIndex(transform) { taps.add(transform); return () => taps.delete(transform); },
      register() { return () => {}; }, registerUpgrade() { return () => {}; },
    },
    on() {}, provide() {}, get() {},
    inject(_deps, callback) { callback(ctx); },
    effect(start) { const stop = start(); if (typeof stop === 'function') stops.push(stop); },
  };
  const dispose = () => { while (stops.length) stops.pop()(); };
  t.after(dispose);
  apply(ctx, {persist: false, guardRoutes: false});
  return {render: html => [...taps].reduce((text, tap) => tap(text), html), dispose};
}

function page(missing = true) {
  class PageURL extends URL {}
  Object.defineProperty(PageURL, 'canParse', {
    value: missing ? undefined : URL.canParse,
    configurable: true, writable: true, enumerable: true,
  });
  return vm.createContext({URL: PageURL, AbortController, AbortSignal});
}

function scripts(html, context) {
  for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(match[1], context);
}

function installed(t) {
  const context = page();
  scripts(bridge(t).render('<head></head>'), context);
  return context;
}

test('the served page supplies URL.canParse before ordinary head consumers', t => {
  const html = '<head><script>globalThis.links = [URL.canParse("https://example.com/docs"),' +
    'URL.canParse("notes.md"), URL.canParse("notes.md", "https://example.com/")];</script></head>';
  const context = page();
  assert.throws(() => scripts(html, context), error => error.name === 'TypeError' && /canParse/.test(error.message));
  scripts(bridge(t).render(html), context);
  assert.deepEqual(Array.from(vm.runInContext('links', context)), [true, false, true]);
});

test('URL parsing results match the native parser for absolute, relative and invalid destinations', t => {
  const context = installed(t);
  const parse = vm.runInContext('URL.canParse', context);
  for (const args of [
    ['https://example.com/path#L2'], ['notes.md'], ['notes.md', 'https://example.com/'],
    ['https://example.com/', 'invalid base'], ['https://[::1'], ['mailto:user@example.com'],
    ['file:///tmp/notes.md'], ['https://例子.测试/文档'], ['https://example.com/\ud800'],
    [undefined], [undefined, 'https://example.com/'], [null], [42], [true],
    ['https://example.com', undefined], ['https://example.com', null],
  ]) assert.equal(Reflect.apply(parse, null, args), Reflect.apply(URL.canParse, null, args));
});

test('coercion errors escape while malformed URL strings return false', t => {
  const context = installed(t);
  const parse = vm.runInContext('URL.canParse', context);
  const order = [];
  const input = {toString() { order.push('url'); return 'notes.md'; }};
  const base = {toString() { order.push('base'); return 'https://example.com/'; }};
  assert.equal(parse(input, base), true);
  assert.deepEqual(order, ['url', 'base']);
  const reason = {message: 'conversion failed'};
  assert.throws(() => parse({toString() { throw reason; }}), error => error === reason);
  assert.throws(() => parse('https://example.com', {toString() { throw reason; }}), error => error === reason);
  for (const args of [[], [Symbol('url')], ['https://example.com', Symbol('base')]]) {
    assert.throws(() => Reflect.apply(parse, null, args), error => error.name === 'TypeError');
  }
  const descriptor = vm.runInContext('Object.getOwnPropertyDescriptor(URL, "canParse")', context);
  assert.equal(descriptor.enumerable, true);
  assert.equal(descriptor.configurable, true);
  assert.equal(descriptor.writable, true);
  assert.equal(parse.name, 'canParse');
  assert.equal(parse.length, 1);
  assert.throws(() => Reflect.construct(parse, ['https://example.com']), error => error.name === 'TypeError');
});

test('existing implementations and installed identities survive repeated injection, and taps are disposed', t => {
  const instance = bridge(t), html = '<head data-host="dsh"></head>';
  const modern = page(false);
  const before = vm.runInContext('Object.getOwnPropertyDescriptor(URL, "canParse")', modern);
  scripts(instance.render(html), modern);
  scripts(instance.render(html), modern);
  const after = vm.runInContext('Object.getOwnPropertyDescriptor(URL, "canParse")', modern);
  for (const key of ['value', 'writable', 'enumerable', 'configurable']) assert.strictEqual(after[key], before[key]);
  const old = page();
  scripts(instance.render(html), old);
  const once = vm.runInContext('URL.canParse', old);
  scripts(instance.render(html), old);
  assert.strictEqual(vm.runInContext('URL.canParse', old), once);
  instance.dispose();
  assert.equal(instance.render(html), html);
});
