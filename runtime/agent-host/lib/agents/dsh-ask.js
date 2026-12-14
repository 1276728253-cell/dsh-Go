import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MCP_SCRIPT = fileURLToPath(new URL('./dsh-ask-mcp.js', import.meta.url));

/** Discovery happens only when an agent process opens; DSH may start later. */
export async function dshMcpServers(cwd, { key }) {
  let discovery;
  try {
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
    discovery = JSON.parse(await readFile(join(home, 'dsh-go', 'ask.json'), 'utf8'));
  } catch { return []; }
  const { url, token } = discovery ?? {};
  if (typeof url !== 'string' || !url || typeof token !== 'string' || !token) return [];
  return [{
    name: 'dsh', command: process.execPath, args: [MCP_SCRIPT],
    env: { DSH_ASK_URL: url, DSH_ASK_TOKEN: token, DSH_ASK_KEY: key, DSH_ASK_CWD: cwd },
  }];
}
