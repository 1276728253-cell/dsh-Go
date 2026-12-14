// Discover commands in an isolated Node/PATH layout; only the valid fake CLI runs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const installers = [
  ['host', new URL('../agent-host/lib/agents/package-install.js', import.meta.url).href],
  ['bridge', new URL('../bridge/dsh-go-bridge/lib/agents/package-install.js', import.meta.url).href],
];
const posix = { skip: process.platform === 'win32' && 'POSIX executable-directory fixture; Windows is not simulated' };

async function fixture(t, installer, { directoryFirst = false, javascript = false, argv } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-manager-command-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nodeBin = join(root, 'node', 'bin'), earlier = join(root, 'earlier'), later = join(root, 'later');
  const cwd = join(root, 'working directory');
  for (const directory of [nodeBin, earlier, later, cwd]) mkdirSync(directory, { recursive: true });
  const node = join(nodeBin, 'node');
  symlinkSync(process.execPath, node);
  if (directoryFirst) mkdirSync(join(earlier, 'npm'), { mode: 0o755 });
  const command = join(later, 'npm'), scriptFile = javascript ? join(later, 'npm fixture.cjs') : command;
  writeFileSync(scriptFile, `#!${process.execPath}\nconsole.log(JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd()}));\n`, { mode: 0o755 });
  if (javascript) symlinkSync(scriptFile, command);
  const script = `
    process.execPath = ${JSON.stringify(node)};
    const {managerCommand,runManager} = await import(${JSON.stringify(installer)});
    const command = managerCommand('npm');
    const result = ${argv === undefined ? 'undefined' : `await runManager(command,${JSON.stringify(argv)},{cwd:${JSON.stringify(cwd)}})`};
    console.log(JSON.stringify({command,result}));
  `;
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 5000,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH')),
      PATH: (directoryFirst ? [earlier, later] : [later]).join(delimiter),
    },
  });
  return { ...JSON.parse(stdout.trim()), expected: { command, scriptFile, node, cwd: realpathSync(cwd) } };
}

for (const [name, installer] of installers) {
  test(`${name}: PATH discovery skips a same-name directory before a valid package manager`, posix, async t => {
    const { command, expected } = await fixture(t, installer, { directoryFirst: true });
    // The invalid baseline selection is observed but never executed.
    assert.deepEqual(command, { name: 'npm', file: expected.command, args: [] });
  });

  test(`${name}: a valid JavaScript entry keeps its literal argv and working directory`, posix, async t => {
    const argv = ['two words', 'literal "quote"', 'semi;colon', 'asterisk*', '$literal'];
    const { command, result, expected } = await fixture(t, installer, { javascript: true, argv });
    assert.deepEqual(command, { name: 'npm', file: expected.node, args: [expected.scriptFile] });
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), { argv, cwd: expected.cwd });
  });
}
