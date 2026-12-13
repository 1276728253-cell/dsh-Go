import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
const options = { skip: !prefix };
const require = prefix && createRequire(resolve(prefix, 'package.json'));
const api = require && await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session-title')));

function prefixArrayWorkDuring(text, run) {
  const split = String.prototype.split;
  const filter = Array.prototype.filter;
  const slice = Array.prototype.slice;
  const words = new WeakSet();
  const counts = { splitLengths: [], filterCalls: 0, filterElements: 0, sliceCalls: 0, sliceElements: 0 };
  String.prototype.split = function (...args) {
    const result = Reflect.apply(split, this, args);
    if (this === text && args[0] === ' ') {
      words.add(result);
      counts.splitLengths.push(result.length);
    }
    return result;
  };
  Array.prototype.filter = function (...args) {
    const result = Reflect.apply(filter, this, args);
    if (words.has(this)) {
      counts.filterCalls++;
      counts.filterElements += result.length;
      words.add(result);
    }
    return result;
  };
  Array.prototype.slice = function (...args) {
    const result = Reflect.apply(slice, this, args);
    if (words.has(this)) {
      counts.sliceCalls++;
      counts.sliceElements += result.length;
      words.add(result);
    }
    return result;
  };
  try {
    return { result: run(), counts };
  } finally {
    String.prototype.split = split;
    Array.prototype.filter = filter;
    Array.prototype.slice = slice;
  }
}

test('title fallback avoids copying the bounded word prefix', options, t => {
  const text = Array.from({ length: 10000 }, (_, i) => 'word' + i).join(' ');
  const { result, counts } = prefixArrayWorkDuring(text, () => api.fallbackSessionTitle(text, 8, 96));
  assert.equal(result, 'word0 word1 word2 word3 word4 word5 word6 word7');
  assert.deepEqual(counts.splitLengths, [8]);
  t.diagnostic(JSON.stringify(counts));
  assert.equal(counts.filterCalls + counts.sliceCalls, 0, 'the bounded words need no further array copies');
});

test('title fallback preserves empty, exact and excess word output', options, () => {
  for (const [text, words, expected] of [
    ['', 1, ''], [' \n\r\t ', 1, ''], ['one', 1, 'one'],
    ['one two', 2, 'one two'], ['one two three', 2, 'one two'],
  ]) assert.equal(api.fallbackSessionTitle(text, words, 96), expected);
});

test('title fallback keeps full cleaning and UTF-8 truncation', options, () => {
  const text = ' \u001b]0;ignored\u0007中文\t🙂\r\né\u200e four five \u001b[31m six\u001b[0m';
  assert.equal(api.fallbackSessionTitle(text, 4, 96), '中文 🙂 é four');
  assert.equal(api.fallbackSessionTitle('\u001b[31m\u001b[0m\u200e', 8, 96), '');
  assert.equal(api.fallbackSessionTitle('🙂 next', 1, 3), '');
  assert.equal(api.fallbackSessionTitle('🙂 next', 1, 4), '🙂');
  assert.equal(api.fallbackSessionTitle('one two', 2, 4), 'one');
  assert.equal(api.fallbackSessionTitle('\ud800 tail', 1, 3), '\ud800');
});

test('title fallback word limits beyond uint32 keep all available words', options, () => {
  for (const words of [0xffffffff, 0x100000000, 0x100000001, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE]) {
    assert.equal(api.fallbackSessionTitle('one two three', words, 96), 'one two three');
  }
});

test('title fallback keeps public parameter failure order', options, () => {
  for (const words of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => api.fallbackSessionTitle(null, words, 0), /maxWords must be a positive integer/);
  }
  assert.throws(() => api.fallbackSessionTitle(null, 1, 0), TypeError);
  assert.throws(() => api.fallbackSessionTitle('valid text', 1, 0), /maxBytes must be a positive integer/);
});
