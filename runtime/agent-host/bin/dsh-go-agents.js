#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { cleanAgentDiagnostic } from '../lib/agents/diagnostics.js';
import { startAgentHost, VERSION } from '../lib/server.js';

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { host: { type: 'string' }, port: { type: 'string' }, data: { type: 'string' }, version: { type: 'boolean' } },
  });
  if (values.version) {
    console.log(VERSION);
  } else {
    if (positionals.length !== 1 || positionals[0] !== 'serve') {
      throw new Error('usage: dsh-go-agents serve [--host 127.0.0.1] [--port 0] [--data <dir>]');
    }
    const port = values.port === undefined ? 0 : Number(values.port);
    if (values.port !== undefined && (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65535)) {
      throw new Error('--port must be an integer from 0 to 65535');
    }
    if (values.host === '' || values.data === '') throw new Error('--host and --data must not be empty');
    const log = message => console.error(cleanAgentDiagnostic(String(message)));
    const service = await startAgentHost({
      host: values.host, port,
      dataRoot: values.data === undefined ? undefined : resolve(values.data),
      logger: { debug: log, warn: log },
    });
    const stop = () => { void service.close().catch(failure => { log(failure.message); process.exitCode = 1; }); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    console.log(service.url);
  }
} catch (failure) {
  console.error(cleanAgentDiagnostic(String(failure.message)));
  process.exitCode = 1;
}
