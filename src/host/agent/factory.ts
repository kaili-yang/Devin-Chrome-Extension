/** Wires an AgentSession to this installation: where Devin is, how to run the guard and the browser tools. */

import { accessSync, constants, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { ChatEvent } from '../../shared/chat.js';
import { MCP_SERVER_NAME } from './guard.js';
import { AgentSession } from './session.js';

export const agentConfigFile = (stateDirectory: string) => join(stateDirectory, 'agent.json');

const runnable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Chrome gives native hosts a minimal PATH, so the location found at install time is used first. */
export function findDevin(stateDirectory: string, env = process.env, home = homedir()): string | null {
  let saved: string | undefined;
  try {
    saved = (JSON.parse(readFileSync(agentConfigFile(stateDirectory), 'utf8')) as { devinPath?: string }).devinPath;
  } catch {}
  const candidates = [env.DEVIN_CHROME_EXT_DEVIN, saved, join(home, '.local/bin/devin'), '/usr/local/bin/devin', '/opt/homebrew/bin/devin'];
  return candidates.find((p): p is string => !!p && isAbsolute(p) && runnable(p)) ?? null;
}

export interface Installation {
  nodePath: string;
  cliPath: string;
  stateDirectory: string;
  runDirectory: string;
}

export interface ChatAgent {
  start(): Promise<void>;
  prompt(text: string): Promise<void>;
  cancel(): void;
  stop(): void;
}

export type AgentFactory = (request: { chatId: string; deviceId: string; model?: string; onEvent: (e: ChatEvent) => void }) => ChatAgent;

/** A model name goes on Devin's command line: letters, digits, dots and dashes only, never an option. */
export const isModelName = (model: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(model);

export function agentFactory(install: Installation, log: (line: string) => void): AgentFactory {
  return ({ chatId, deviceId, model, onEvent }) => {
    const devinPath = findDevin(install.stateDirectory);
    const refuse = (text: string): ChatAgent => ({
      start: async () => onEvent({ kind: 'ended', text, error: true }),
      prompt: async () => {},
      cancel: () => {},
      stop: () => {},
    });
    if (!devinPath) return refuse('The Devin CLI was not found. Install it, then run the Devin Chrome Extension install command again.');
    if (model && !isModelName(model)) return refuse('That model name is not valid.');
    return new AgentSession({
      agentDir: join(install.stateDirectory, 'agent'),
      sessionId: chatId,
      devinPath,
      model,
      guardArgv: (tempDir) => [install.nodePath, install.cliPath, 'guard', tempDir],
      mcpServer: (ws) => ({
        name: MCP_SERVER_NAME,
        command: install.nodePath,
        args: [install.cliPath, 'mcp'],
        env: Object.entries({
          DEVIN_CHROME_EXT_STATE_DIR: install.stateDirectory,
          DEVIN_CHROME_EXT_RUN_DIR: install.runDirectory,
          // The chat id is the browser session id, so the tab the user shares lands in the agent's group.
          DEVIN_CHROME_EXT_SESSION: chatId,
          DEVIN_CHROME_EXT_CLIENT: 'sidepanel',
          // This browser only: the panel's agent may not reach into other profiles.
          DEVIN_CHROME_EXT_BROWSER: deviceId,
          DEVIN_CHROME_EXT_LOCK_BROWSER: '1',
          // An empty folder: the panel's agent has nothing local to upload.
          DEVIN_CHROME_EXT_UPLOAD_DIRS: ws.workDir,
        }).map(([name, value]) => ({ name, value })),
      }),
      onEvent,
      log,
    });
  };
}
