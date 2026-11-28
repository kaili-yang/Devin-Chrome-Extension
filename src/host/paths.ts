import { homedir } from 'node:os';
import { join } from 'node:path';

/** Kept short on purpose: unix socket paths are limited to ~104 bytes on macOS. */
export function stateDir(): string {
  return process.env.DEVIN_CHROME_EXT_STATE_DIR ?? join(homedir(), '.local', 'state', 'devin-chrome-extension');
}

export function runDir(): string {
  return process.env.DEVIN_CHROME_EXT_RUN_DIR ?? join(stateDir(), 'run');
}

export function nativeHostLogPath(): string {
  return join(stateDir(), 'native-host.log');
}
