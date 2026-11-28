import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST_NAME } from '../shared/protocol.js';
import { VERSION } from '../shared/version.js';
import { agentConfigFile, agentFactory } from './agent/factory.js';
import { runGuard } from './agent/guard.js';
import { BridgeClient, discoverSockets } from './bridgeClient.js';
import { browserTargets, hostManifestPath, install, uninstall } from './install.js';
import { createMcpServer, prepareArgs } from './mcpServer.js';
import { startNativeHost } from './nativeHost.js';
import { nativeHostLogPath, runDir, stateDir } from './paths.js';

const cliPath = fileURLToPath(import.meta.url);
const extensionDir = resolve(dirname(cliPath), '..', 'extension');
const extensionManifest = join(extensionDir, 'manifest.json');

function mcpAddArgs(): string[] {
  return ['mcp', 'add', '-s', 'user', 'devin-chrome-extension', '--', process.execPath, cliPath, 'mcp'];
}

async function runMcp(): Promise<void> {
  const bridge = new BridgeClient({ runDir: runDir(), sessionId: process.env.DEVIN_CHROME_EXT_SESSION ?? randomUUID(), client: process.env.DEVIN_CHROME_EXT_CLIENT ?? 'devin', deviceId: process.env.DEVIN_CHROME_EXT_BROWSER, lockBrowser: process.env.DEVIN_CHROME_EXT_LOCK_BROWSER === '1' });
  const server = createMcpServer(bridge, VERSION);
  await server.connect(new StdioServerTransport());
  const shutdown = () => {
    bridge.close();
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.on('SIGTERM', shutdown);
}

async function runNativeHost(): Promise<void> {
  const logPath = nativeHostLogPath();
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  try {
    if (statSync(logPath).size > 1024 * 1024) truncateSync(logPath, 0);
  } catch {}
  // stdout carries native-messaging frames, so all diagnostics go to the log file.
  const log = (line: string) => appendFileSync(logPath, `${new Date().toISOString()} [${process.pid}] ${line}\n`);
  process.on('uncaughtException', (err) => {
    log(`uncaught: ${err.stack ?? err.message}`);
    process.exit(1);
  });
  log(`native host start args=${JSON.stringify(process.argv.slice(3))}`);
  const createAgent = agentFactory({ nodePath: process.execPath, cliPath, stateDirectory: stateDir(), runDirectory: runDir() }, log);
  const host = await startNativeHost({ input: process.stdin, output: process.stdout, runDir: runDir(), log, createAgent });
  process.stdin.on('end', () => void host.close().then(() => process.exit(0)));
  process.on('SIGTERM', () => void host.close().then(() => process.exit(0)));
}

function runInstall(register: boolean, extraExtensionIds: string[]): void {
  if (!existsSync(extensionManifest)) throw new Error(`Extension not built: ${extensionManifest} missing. Run \`pnpm build\` first.`);
  const result = install({ cliPath, extensionManifestPath: extensionManifest, extraExtensionIds });
  // Remember where Devin is for the side panel: Chrome starts the helper without the user's PATH.
  try {
    const devinPath = execFileSync('/bin/sh', ['-c', 'command -v devin'], { encoding: 'utf8' }).trim();
    writeFileSync(agentConfigFile(stateDir()), `${JSON.stringify({ devinPath })}\n`, { mode: 0o600 });
  } catch {}
  console.log(`Native host registered (${NATIVE_HOST_NAME}):`);
  for (const m of result.manifests) console.log(`  ${m}`);
  console.log(`Wrapper: ${result.wrapperPath}`);
  console.log(`Allowed extension ids: ${result.allowedIds.join(', ')}\n`);
  console.log('Load the extension:');
  console.log('  1. Open chrome://extensions and enable "Developer mode"');
  console.log(`  2. "Load unpacked" → ${extensionDir}`);
  console.log(`  3. Check the id is ${result.extensionId}\n`);
  if (register) {
    try {
      execFileSync('devin', mcpAddArgs(), { stdio: 'inherit' });
      console.log('\nRegistered MCP server "devin-chrome-extension" for all Devin sessions (user scope).');
    } catch {
      console.log('\nCould not run `devin`. Register the MCP server manually:');
      console.log(`  devin ${mcpAddArgs().map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}`);
    }
  } else {
    console.log('Register the MCP server with Devin (or rerun with --register):');
    console.log(`  devin ${mcpAddArgs().map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}`);
  }
}

async function runDoctor(): Promise<number> {
  let ok = true;
  const check = (pass: boolean, label: string, hint = '') => {
    console.log(`${pass ? '✓' : '✗'} ${label}${!pass && hint ? `\n    → ${hint}` : ''}`);
    if (!pass) ok = false;
  };
  check(existsSync(extensionManifest), `extension built at ${extensionDir}`, 'pnpm build');
  const wrapper = join(stateDir(), 'native-host');
  check(existsSync(wrapper), `native host wrapper ${wrapper}`, 'devin-chrome-extension install');
  for (const t of browserTargets()) {
    const p = hostManifestPath(t);
    if (existsSync(p)) {
      const m = JSON.parse(readFileSync(p, 'utf8')) as { path: string; allowed_origins: string[] };
      check(m.path === wrapper, `${t.name}: host manifest → ${m.allowed_origins.join(', ')}`, 'devin-chrome-extension install');
    }
  }
  const sockets = discoverSockets(runDir());
  check(sockets.length > 0, `native host running (${sockets.length} socket${sockets.length === 1 ? '' : 's'} in ${runDir()})`,
    'Chrome starts it when the extension connects: make sure Chrome is open and the extension is enabled. Log: ' + nativeHostLogPath());
  if (sockets.length) {
    const bridge = new BridgeClient({ runDir: runDir(), sessionId: `doctor-${randomUUID()}`, client: 'doctor' });
    const s = await bridge.status();
    bridge.close();
    check(s.connected && !!s.extension, s.extension
      ? `extension connected: ${s.extension.browser} v${s.extension.version} (host pid ${s.hostPid}, ${s.sessions} session(s))`
      : 'extension connected', 'Reload the extension in chrome://extensions');
  }
  return ok ? 0 : 1;
}

/** Debug helper: call one tool from the terminal, e.g. `devin-chrome-extension call navigate '{"url":"example.com"}'`. */
async function runCall(tool: string, json: string | undefined, out: string | undefined): Promise<number> {
  const bridge = new BridgeClient({ runDir: runDir(), sessionId: process.env.DEVIN_CHROME_EXT_SESSION ?? 'cli', client: 'cli', deviceId: process.env.DEVIN_CHROME_EXT_BROWSER });
  const result = await bridge.call(tool, await prepareArgs(tool, json ? (JSON.parse(json) as Record<string, unknown>) : {}));
  bridge.close();
  let n = 0;
  for (const block of result.content) {
    if (block.type === 'text') console.log(block.text);
    else {
      const file = out ? (result.content.length > 1 ? out.replace(/(\.\w+)?$/, `-${n++}$1`) : out) : null;
      if (file) writeFileSync(file, Buffer.from(block.data, 'base64'));
      console.log(`[image ${block.mimeType}, ${Math.round((block.data.length * 3) / 4 / 1024)} KB${file ? ` → ${file}` : ''}]`);
    }
  }
  return result.isError ? 1 : 0;
}

const USAGE = `devin-chrome-extension ${VERSION}

Usage:
  devin-chrome-extension install [--register] [--extension-id <id>]...
                                      register the native host with Chrome (and the MCP server with Devin)
  devin-chrome-extension uninstall              remove native host manifests
  devin-chrome-extension doctor                 check the whole chain
  devin-chrome-extension call <tool> [json] [--out file]   invoke one browser tool (debugging)
  devin-chrome-extension mcp                    MCP stdio server (started by Devin)
  devin-chrome-extension native-host            native messaging host (started by Chrome)
`;

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    const v = rest[i + 1];
    rest.splice(i, 2);
    return v;
  };
  switch (cmd) {
    case 'guard': {
      // The side panel agent's PreToolUse hook; see agent/lockdown.ts.
      const { code, output } = runGuard(rest[0]);
      process.stdout.write(output);
      process.exitCode = code;
      return;
    }
    case 'mcp':
      return runMcp();
    case 'native-host':
      return runNativeHost();
    case 'install':
    {
      const ids: string[] = [];
      while (rest.includes('--extension-id')) ids.push(flag('--extension-id') ?? '');
      return runInstall(rest.includes('--register'), ids);
    }
    case 'uninstall':
      for (const p of uninstall()) console.log(`removed ${p}`);
      return;
    case 'doctor':
      process.exitCode = await runDoctor();
      return;
    case 'call': {
      const out = flag('--out');
      if (!rest[0]) throw new Error('usage: devin-chrome-extension call <tool> [json] [--out file]');
      process.exitCode = await runCall(rest[0], rest[1], out);
      return;
    }
    default:
      process.stdout.write(USAGE);
      process.exitCode = cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0;
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
