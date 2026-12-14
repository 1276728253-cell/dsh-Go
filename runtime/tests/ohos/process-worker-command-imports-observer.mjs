// Test-only --import: ordinary/main Workers install no hook and emit no records.
import { workerData } from 'node:worker_threads';
import { registerHooks } from 'node:module';
import { Buffer } from 'node:buffer';

const probe = workerData?.env?.DSH_GO_TEST_WORKER_COMMAND_IMPORTS;
if (workerData?.dshOhosVirtualProcess?.protocol === 1 && ['printf', 'rg', 'git'].includes(probe)) {
  const prefix = '@@DSH_GO_WORKER_COMMAND_IMPORTS@@';
  let loads = 0;
  const files = new Set();
  const report = record => process.stderr.write(prefix + JSON.stringify({ probe, ...record }) + '\n');
  registerHooks({ load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url.startsWith('file:')) {
      const source = result.source;
      const sourceBytes = typeof source === 'string' ? Buffer.byteLength(source)
        : ArrayBuffer.isView(source) || source instanceof ArrayBuffer ? source.byteLength : null;
      loads++; files.add(url);
      // A null/unavailable source is unknown, never a measured zero-byte file.
      report({ kind: 'load', url, format: result.format, sourceBytes });
    }
    return result;
  } });
  report({ kind: 'begin', node: process.version });
  // Natural Worker completion lets its stderr writes drain. The test requires
  // this final record, its counts, and the complete collector before comparing.
  process.once('beforeExit', () => report({ kind: 'end', loads, uniqueFiles: files.size }));
}
