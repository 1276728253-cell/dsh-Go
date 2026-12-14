// A local ACP peer: all configuration and barriers belong to its test directory.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { createHash } = require('node:crypto');
const root = process.env.FAKE_AGY_ROOT;
const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
const atomic = (name, text) => {
  const file = path.join(root, name), temporary = file + '.tmp';
  fs.writeFileSync(temporary, text);
  fs.renameSync(temporary, file);
};
const records = [];
const log = value => {
  records.push({ stamp: process.hrtime.bigint().toString(), pid: process.pid, ...value });
  atomic(`calls-${process.pid}.json`, JSON.stringify(records));
};
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const mark = name => atomic(`${name}-${process.pid}`, 'ready');
const waitFor = (name, run) => {
  const ready = () => {
    if (!fs.existsSync(path.join(root, name))) return;
    watcher.close();
    run();
  };
  const watcher = fs.watch(root, ready);
  ready();
};
const methods = config.methods ?? [
  { id: 'oauth-personal', name: 'Google account' },
  { id: 'gemini-api-key', name: 'Gemini API key' },
  { id: 'agent-platform', name: 'Agent Platform' },
];
const reply = (message, result) => send({ id: message.id, result });
let authentication;
log({ event: 'spawn', argv: process.argv.slice(2), keyFingerprint: process.env.GEMINI_API_KEY
  ? createHash('sha256').update(process.env.GEMINI_API_KEY).digest('hex') : null });
setInterval(() => {}, 60_000);
process.on('SIGTERM', () => {
  mark('stopping');
  if (config.holdClose) waitFor('release-close', () => process.exit(0));
  else process.exit(0);
});
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === undefined) {
    log({ response: message });
    if (message.id === 'client-request' && authentication) reply(authentication, {});
    return;
  }
  log({ method: message.method, params: message.params });
  mark(message.method.replaceAll('/', '-'));
  if (config.exitAt === message.method) process.exit(0);
  if (message.method === 'initialize') {
    const auth = {
      ...(config.status ? { status: {} } : {}),
      ...(config.logout === false ? {} : { logout: {} }),
    };
    const answer = () => reply(message, { protocolVersion: 1, authMethods: methods, agentCapabilities: { auth } });
    if (config.holdInitialize) waitFor('release-initialize', answer);
    else answer();
  } else if (message.method === 'auth/status') {
    const answer = () => reply(message, { state: config.state ?? 'unknown' });
    if (config.holdStatus) waitFor('release-status', answer);
    else answer();
  } else if (message.method === 'logout') {
    if (config.failLogout) send({ id: message.id, error: { code: -32001, message: 'fixture logout failed' } });
    else reply(message, {});
  } else if (message.method === 'authenticate') {
    authentication = message;
    if (config.clientRequest) {
      send({ id: 'client-request', method: 'fs/read_text_file', params: { path: path.join(root, 'unused') } });
    } else if (config.holdAuth) waitFor('finish', () => reply(message, {}));
    else reply(message, {});
  } else send({ id: message.id, error: { code: -32601, message: 'unexpected test method' } });
});
