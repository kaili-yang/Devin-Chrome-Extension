import { homedir } from 'node:os';
import { join } from 'node:path';

/** Kept short on purpose: unix socket paths are limited to ~104 bytes on macOS. */
export function stateDir(): string {
  return process.env.TABREIN_STATE_DIR ?? join(homedir(), '.local', 'state', 'tabrein');
}

export function runDir(): string {
  return process.env.TABREIN_RUN_DIR ?? join(stateDir(), 'run');
}

export function nativeHostLogPath(): string {
  return join(stateDir(), 'native-host.log');
}
