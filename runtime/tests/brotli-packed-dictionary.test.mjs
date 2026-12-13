import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import test from 'node:test';
import zlib, { brotliCompressSync } from 'node:zlib';

const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;

test('brotli decodes with the same shared word dictionary', { skip: !prefix }, () => {
  const require = createRequire(resolve(prefix, 'package.json'));
  const decompress = require('brotli/decompress.js');
  const data = require('brotli/dec/dictionary.js');
  const words = data.dictionary;
  assert.equal(Object.getPrototypeOf(words), Uint8Array.prototype);
  assert.equal(words.byteOffset, 0);
  assert.equal(words.buffer.byteLength, 122784);
  assert.equal(words.byteLength, 122784);
  assert.equal(createHash('sha256').update(words).digest('hex'),
    '20e42eb1b511c21806d4d227d07e5dd06877d8ce7b3a817f378f313653f35c70');
  for (const text of [
    'The compression dictionary contains common words and phrases.',
    '中文与 Unicode 🙂 Привет مرحبا'.repeat(100),
    '',
  ]) {
    const sample = Buffer.from(text);
    assert.deepEqual(Buffer.from(decompress(brotliCompressSync(sample))), sample);
  }
  data.init();
  assert.equal(data.dictionary, words);

  // Count the decoder's loaded sources, including transitive dictionary imports.
  // Both packed implementations fit this budget; the literal dictionary does not.
  const packageRoot = dirname(require.resolve('brotli/package.json')) + sep;
  const loadedBytes = Object.keys(require.cache)
    .filter(path => path.startsWith(packageRoot) && path.endsWith('.js'))
    .reduce((total, path) => total + statSync(path).size, 0);
  assert.ok(loadedBytes < 200_000, `brotli loaded ${loadedBytes} source bytes`);
});

test('brotli keeps one decoded dictionary backing store', { skip: !prefix }, t => {
  const require = createRequire(resolve(prefix, 'package.json'));
  const path = require.resolve('brotli/dec/dictionary.js');
  const cached = require.cache[path];
  const decompress = zlib.brotliDecompressSync;
  let decoded;
  delete require.cache[path];
  zlib.brotliDecompressSync = (...args) => (decoded = decompress(...args));
  try {
    const data = require(path);
    data.init();
    assert.ok(decoded, 'the packed dictionary was decoded');
    const duplicateBytes = data.dictionary.buffer === decoded.buffer ? 0 : data.dictionary.byteLength;
    t.diagnostic(`duplicate dictionary bytes: ${duplicateBytes}`);
    assert.equal(duplicateBytes, 0, 'dictionary initialization should reuse the decoded bytes');
  } finally {
    zlib.brotliDecompressSync = decompress;
    if (cached) require.cache[path] = cached;
    else delete require.cache[path];
  }
});
