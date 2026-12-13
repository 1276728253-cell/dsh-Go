import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createBudgetLedger } from '../src/budget-ledger.js';
import { recoverAdmission } from '../src/budget.js';
import { MediaError } from '../src/errors.js';

const catalog = JSON.parse(await readFile(new URL('../data/models.json', import.meta.url), 'utf8'));
const model = catalog.models.find(row => row.profile === 'ark-video');
const outcome = promise => promise.then(value => ({ value }), error => ({ error }));

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'media-recovery-storage-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace'), hostStateDir = join(root, 'host-state');
  await mkdir(workspace);
  const rid = 'm_' + randomUUID(), sessionId = 'recovery-storage-session';
  const request = {
    prompt: 'local recovery fixture', n: 1, refs: [],
    service: { id: 'video', provider: 'ark', profile: 'ark-video', baseUrl: 'https://ark.cn-beijing.volces.com' },
    model,
  };
  const ledger = createBudgetLedger(join(hostStateDir, 'budget'));
  const { record } = await ledger.reserve({ rid, estimateMicros: 1_000_000, payload: request, request: {
    sessionId, serviceId: request.service.id, modelId: model.id, profile: request.service.profile,
    region: 'configured-endpoint', baseUrl: request.service.baseUrl, keyRef: 'DSH_MEDIA_SLOT_1_API_KEY',
    cwd: workspace, workspaceRoot: workspace,
    paramsHash: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
  } });
  await ledger.beginSubmission(rid, record.identity);
  await ledger.markSubmitted(rid, record.identity, 'existing-provider-task');
  await ledger.settle(rid, record.identity, { chargeMicros: record.estimateMicros, basis: 'estimate' });
  const context = { hostStateDir, sessionId, signal: new AbortController().signal,
    authorizeWorkspace: async () => ({ cwd: workspace, workspaceRoot: workspace, mode: 'workspace-write' }) };
  const ledgerPath = join(hostStateDir, 'budget', 'ledger-v1.json');
  const ledgerBefore = await readFile(ledgerPath), stateBefore = await ledger.snapshot();
  const works = join(hostStateDir, 'works'), indexPath = join(works, record.outputDate, rid + '.json');
  const original = join(workspace, 'original.mp4'), originalBytes = Buffer.from('local original bytes');
  await writeFile(original, originalBytes);
  const media = { v: 1, rid, kind: 'video', status: 'done',
    request: { provider: 'ark', model: model.id, label: model.label, n: 1, refs: 0 }, prompt: request.prompt,
    items: [{ path: original, mime: 'video/mp4', width: 16, height: 16,
      bytes: originalBytes.length, duration: 1, codec: 'h264' }] };
  const index = { schemaVersion: 1, rid, sessionId, createdAt: new Date().toISOString(), cwd: workspace, media };
  const recover = () => recoverAdmission(rid, context);
  const missing = await recover();
  assert.equal(missing.completed, undefined);
  assert.equal(missing.providerTaskId, 'existing-provider-task');
  return { works, indexPath, recover,
    async unchanged() {
      assert.deepEqual(await readFile(ledgerPath), ledgerBefore);
      assert.deepEqual(await ledger.snapshot(), stateBefore);
      assert.deepEqual(await readFile(original), originalBytes);
    },
    async restored() {
      await mkdir(dirname(indexPath), { recursive: true });
      await writeFile(indexPath, JSON.stringify(index));
      assert.deepEqual((await recover()).completed.meta, media);
      // This refusal is thrown inside the index try block and must retain its identity.
      const outside = { ...index, media: { ...media, items: [{ ...media.items[0], path: join(root, 'outside.mp4') }] } };
      await writeFile(indexPath, JSON.stringify(outside));
      await assert.rejects(recover(), error => error instanceof MediaError && error.code === 'permission');
      await writeFile(indexPath, JSON.stringify(index));
      assert.deepEqual((await recover()).completed.meta, media);
    },
  };
}

function storageFailure(error) {
  assert.ok(error instanceof MediaError);
  assert.equal(error.code, 'storage');
  assert.equal(error.message, new MediaError('storage').message);
  assert.equal(error.cause, undefined);
}

test('malformed recovery index reports storage and can recover after the index is repaired', async t => {
  const f = await fixture(t);
  await mkdir(dirname(f.indexPath), { recursive: true });
  const malformed = 'private-index-fixture is not JSON';
  await writeFile(f.indexPath, malformed);
  const failed = await outcome(f.recover());
  assert.equal(await readFile(f.indexPath, 'utf8'), malformed);
  await f.unchanged();
  await f.restored();
  await f.unchanged();
  t.diagnostic(JSON.stringify({ scenario: 'malformed-index', error: failed.error?.name,
    code: failed.error?.code, message: failed.error?.message, controls: 'missing/completed/permission/unchanged' }));
  storageFailure(failed.error);
});

test('non-directory recovery path reports storage and leaves existing state intact', async t => {
  const f = await fixture(t);
  const obstacle = 'ordinary file in place of the works directory';
  await writeFile(f.works, obstacle);
  const failed = await outcome(f.recover());
  assert.equal(await readFile(f.works, 'utf8'), obstacle);
  await f.unchanged();
  await rm(f.works);
  await f.restored();
  await f.unchanged();
  t.diagnostic(JSON.stringify({ scenario: 'non-directory', error: failed.error?.name,
    code: failed.error?.code, message: failed.error?.message, controls: 'missing/completed/permission/unchanged' }));
  storageFailure(failed.error);
});
