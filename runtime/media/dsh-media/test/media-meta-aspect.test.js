import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogModel } from '../src/config.js';
import { createDescriptor } from '../src/adapters.js';
import { mediaMeta } from '../src/media-engine.js';

function observe(t, options) {
  const request = {
    prompt: '画一只在窗台上打盹的橘猫', n: 1, refs: [],
    service: { id: 'office', provider: 'openai', profile: 'openai-gpt-image', baseUrl: 'https://api.openai.com/v1' },
    model: catalogModel('gpt-image-2'), ...options,
  };
  const before = structuredClone(request);
  const descriptor = createDescriptor(request);
  const meta = mediaMeta(request, 'm_11111111-1111-4111-8111-111111111111', 'done');
  const unchanged = JSON.stringify(request) === JSON.stringify(before);
  t.diagnostic(JSON.stringify({ options, wire: descriptor.body, meta: meta.request, requestUnchanged: unchanged }));
  assert.deepEqual(request, before, 'metadata must not change the provider request or saved request identity');
  return { descriptor, meta };
}

test('size-only image metadata preserves the catalog aspect for card regeneration', t => {
  const { descriptor, meta } = observe(t, { size: '1024x1536' });
  assert.equal(descriptor.body.size, '1024x1536');
  assert.equal(meta.request.aspect, '2:3');
});

test('an explicit image aspect remains unchanged in metadata and the provider descriptor', t => {
  const { descriptor, meta } = observe(t, { aspect: '3:2' });
  assert.equal(descriptor.body.size, '1536x1024');
  assert.equal(meta.request.aspect, '3:2');
});

test('omitted size and aspect stay omitted instead of inventing a provider default', t => {
  const { descriptor, meta } = observe(t, {});
  assert.equal(Object.hasOwn(descriptor.body, 'size'), false);
  assert.equal(Object.hasOwn(meta.request, 'aspect'), false);
});
