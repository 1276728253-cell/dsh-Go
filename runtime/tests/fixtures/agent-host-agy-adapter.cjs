// A local ACP peer for the real bundled authentication entry; no agy is run.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const directory = process.argv[2];
const calls = [];
const record = method => {
  calls.push(method);
  const file = path.join(directory, String(process.pid) + '.json');
  const temporary = file + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, calls,
    keyHash: crypto.createHash('sha256').update(process.env.GEMINI_API_KEY ?? '').digest('hex') }));
  fs.renameSync(temporary, file);
};
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  record(message.method);
  if (message.method === 'initialize') send(message.id, {
    protocolVersion: 1, agentCapabilities: { auth: { logout: {} } },
    authMethods: [
      { id: 'oauth-personal', name: 'Google' },
      { id: 'gemini-api-key', name: 'Gemini Key' },
      { id: 'agent-platform', name: 'Agent platform' },
    ],
  });
  else if (message.method === 'logout' || message.method === 'authenticate') send(message.id, {});
  else if (message.method === 'session/new') send(message.id, { sessionId: 'fixture-' + process.pid });
});
