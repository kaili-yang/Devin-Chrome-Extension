/**
 * One side panel conversation: a locked-down `devin acp` process, spoken to over the Agent Client Protocol
 * (JSON-RPC, one message per line). The client offers no file or terminal capability, refuses every
 * permission request, and ends the process the moment anything outside the allow rule appears to have run.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import type { ChatEvent } from '../../shared/chat.js';
import { isAllowedCall } from './guard.js';
import { createWorkspace, preflight, removeWorkspace, type Workspace } from './lockdown.js';

export interface AgentOptions {
  agentDir: string;
  sessionId: string;
  devinPath: string;
  model?: string;
  guardArgv: (tempDir: string) => string[];
  /** The browser tools, passed to Devin for this session only. */
  mcpServer: (ws: Workspace) => { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };
  onEvent: (event: ChatEvent) => void;
  log?: (line: string) => void;
  spawnAgent?: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;
}

const START_TIMEOUT_MS = 60_000;
const MAX_EVENT_TEXT = 20_000;

interface Call {
  name?: string;
  input?: unknown;
  title?: string;
  status?: string;
}

interface Rpc {
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { message?: string };
}

export class AgentSession {
  private proc: ChildProcess | null = null;
  private ws: Workspace | null = null;
  private sessionKey = '';
  private nextId = 1;
  private buffer = '';
  private readonly waiting = new Map<number | string, (m: Rpc) => void>();
  private readonly calls = new Map<string, Call>();
  private ended = false;
  private busy = false;

  constructor(private readonly opts: AgentOptions) {}

  async start(): Promise<void> {
    try {
      this.ws = createWorkspace(this.opts.agentDir, this.opts.sessionId, this.opts.guardArgv);
      await preflight(this.ws);
      if (this.ended) return;
      this.launch(this.ws);
      await this.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'devin-chrome-extension-sidepanel', version: '1' },
      });
      const created = await this.request('session/new', { cwd: this.ws.workDir, mcpServers: [this.opts.mcpServer(this.ws)] });
      this.sessionKey = created.sessionId;
      if (!this.sessionKey) throw new Error('Devin did not open a session.');
      const model = created.configOptions?.find((o: { id?: string; category?: string }) => o.category === 'model' || o.id === 'model');
      this.emit({ kind: 'ready', model: this.opts.model ?? model?.currentValue });
    } catch (err) {
      this.end((err as Error).message, true);
    }
  }

  async prompt(text: string): Promise<void> {
    if (this.ended || !this.sessionKey) return this.emit({ kind: 'error', text: 'The agent is not running.' });
    if (this.busy) return this.emit({ kind: 'error', text: 'The agent is still working. Stop it first.' });
    this.busy = true;
    try {
      const r = await this.request('session/prompt', { sessionId: this.sessionKey, prompt: [{ type: 'text', text }] }, 0);
      this.emit({ kind: 'turn_end', reason: String(r.stopReason ?? 'end_turn') });
    } catch (err) {
      if (!this.ended) this.emit({ kind: 'error', text: (err as Error).message });
    } finally {
      this.busy = false;
    }
  }

  cancel(): void {
    if (this.sessionKey && !this.ended) this.write({ method: 'session/cancel', params: { sessionId: this.sessionKey } });
  }

  stop(): void {
    this.end('The conversation was closed.', false);
  }

  // ---------- process and protocol ----------

  private launch(ws: Workspace) {
    const args = ['acp', ...(this.opts.model ? ['--model', this.opts.model] : [])];
    // Chrome starts native hosts with a minimal environment, and nothing in it should steer the agent.
    const env: NodeJS.ProcessEnv = {
      HOME: process.env.HOME,
      USER: process.env.USER,
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: ws.configHome,
      TMPDIR: ws.tempDir,
    };
    const start = this.opts.spawnAgent ?? ((command, argv, options) => spawn(command, argv, { ...options, stdio: ['pipe', 'pipe', 'pipe'] }));
    const proc = start(this.opts.devinPath, args, { cwd: ws.workDir, env });
    this.proc = proc;
    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (d: string) => this.read(d));
    proc.stderr?.on('data', () => {});
    proc.stdin!.on('error', () => {});
    proc.on('error', (err) => this.end(`Could not start Devin (${this.opts.devinPath}): ${err.message}`, true));
    proc.on('exit', (code) => this.end(`Devin exited (code ${code}). If you are signed out, run "devin auth login".`, true));
  }

  private write(message: object) {
    this.proc?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private request(method: string, params: object, timeoutMs = START_TIMEOUT_MS): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = timeoutMs ? setTimeout(() => done({ error: { message: `Devin did not answer ${method} in time.` } }), timeoutMs) : null;
      const done = (m: Rpc) => {
        if (timer) clearTimeout(timer);
        this.waiting.delete(id);
        if (m.error) reject(new Error(m.error.message ?? `${method} failed`));
        else resolve(m.result ?? {});
      };
      this.waiting.set(id, done);
      this.write({ id, method, params });
    });
  }

  private read(chunk: string) {
    this.buffer += chunk;
    let end: number;
    while (!this.ended && (end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let m: Rpc;
      try {
        m = JSON.parse(line) as Rpc;
      } catch {
        continue;
      }
      if (m.method && m.id !== undefined) this.refuse(m);
      else if (m.id !== undefined) this.waiting.get(m.id)?.(m);
      else if (m.method === 'session/update') this.update(m.params?.update ?? {});
    }
  }

  /** Nothing the agent asks the client for is granted. */
  private refuse(m: Rpc) {
    if (m.method !== 'session/request_permission') {
      this.write({ id: m.id, error: { code: -32601, message: 'Not supported' } });
      return;
    }
    const option = (m.params?.options as Array<{ optionId: string; kind: string }> | undefined)?.find((o) => o.kind === 'reject_once');
    this.write({ id: m.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
    this.emit({ kind: 'notice', text: `Refused a request for more access: ${String(m.params?.toolCall?.title ?? 'unnamed tool')}` });
  }

  private update(u: any) {
    if (u.sessionUpdate === 'agent_message_chunk') {
      const text = String(u.content?.text ?? '');
      if (text) this.emit({ kind: 'text', text: text.slice(0, MAX_EVENT_TEXT) });
      return;
    }
    if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return;
    const call = this.calls.get(u.toolCallId) ?? {};
    this.calls.set(u.toolCallId, call);
    call.name = u._meta?.['cognition.ai/inferenceToolName'] ?? call.name;
    call.input = u.rawInput ?? call.input;
    call.title = u.title ?? call.title;
    call.status = u.status ?? call.status;
    // The only reads the rules allow are Devin fetching a large tool result it set aside; say so, so that
    // it is not mistaken for the agent reading the user's files.
    const readBack = call.name === 'read' && isAllowedCall(call.name, call.input, this.ws!.tempDir);
    const title = readBack ? 'Reading a large browser result' : String(call.title ?? call.name ?? 'tool');

    // The guard failing, or anything outside the rule having run, means the confinement cannot be trusted.
    if (/^hook (failed|error|timed out)/i.test(title)) return this.violation('the tool guard failed');
    if (call.status === 'completed' && !isAllowedCall(call.name, call.input, this.ws!.tempDir)) {
      // The input goes to the local log only, to let the user see what was touched.
      this.opts.log?.(`outside the rule: name=${call.name} input=${JSON.stringify(call.input)?.slice(0, 300)}`);
      return this.violation(`a tool outside the browser ran (${String(call.name ?? title).slice(0, 80)})`);
    }
    // The guard reports each refusal as a pseudo call of its own; the refused call itself says enough.
    if (/^hook /i.test(title)) return;
    this.emit({ kind: 'tool', id: String(u.toolCallId), title: title.slice(0, 200), status: String(call.status ?? 'in_progress') });
  }

  private violation(why: string) {
    this.opts.log?.(`SAFETY STOP session=${this.opts.sessionId}: ${why}`);
    this.end(`Safety stop: ${why}. The agent was ended. Check what it did before starting again.`, true);
  }

  private end(reason: string, isError: boolean) {
    if (this.ended) return;
    this.ended = true;
    // SIGKILL: a safety stop must not give the agent a chance to finish anything.
    this.proc?.kill('SIGKILL');
    for (const done of [...this.waiting.values()]) done({ error: { message: reason } });
    try {
      removeWorkspace(this.opts.agentDir, this.opts.sessionId);
    } catch (err) {
      this.opts.log?.(`could not remove the session folder: ${(err as Error).message}`);
    }
    this.emit({ kind: 'ended', text: reason, error: isError });
  }

  private emit(event: ChatEvent) {
    this.opts.onEvent(event);
  }
}
