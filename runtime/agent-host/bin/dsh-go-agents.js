#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { cleanAgentDiagnostic } from '../lib/agents/diagnostics.js';
import { startAgentHost, VERSION } from '../lib/server.js';

const log = message => console.error(cleanAgentDiagnostic(String(message)));

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { host: { type: 'string' }, port: { type: 'string', default: '0' }, data: { type: 'string' }, version: { type: 'boolean' } },
  });
  if (values.version) {
    console.log(VERSION);
  } else {
    if (positionals.length !== 1 || positionals[0] !== 'serve') {
      throw new Error('usage: dsh-go-agents serve [--host 127.0.0.1] [--port 0] [--data <dir>]');
    }
    const port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port > 65535) throw new Error('--port must be an integer from 0 to 65535');
    if (values.host === '' || values.data === '') throw new Error('--host and --data must not be empty');
    const service = await startAgentHost({
      host: values.host, port,
      dataRoot: values.data && resolve(values.data),
      logger: { debug: log, warn: log },
    });
    const stop = () => { service.close().catch(failure => { log(failure.message); process.exitCode = 1; }); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    console.log(service.url);
  }
} catch (failure) {
  log(failure.message);
  process.exitCode = 1;
}
