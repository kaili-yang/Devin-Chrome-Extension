/** Messages of the side panel chat, between the extension and the native host. */

export type ChatEvent =
  | { kind: 'ready'; model?: string }
  /** A piece of the agent's reply. */
  | { kind: 'text'; text: string }
  | { kind: 'tool'; id: string; title: string; status: string }
  | { kind: 'notice'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'turn_end'; reason: string }
  /** The agent process is gone; a new conversation is needed. */
  | { kind: 'ended'; text: string; error: boolean };

export type ChatCommand =
  | { type: 'chat_start'; chatId: string; deviceId: string; model?: string }
  | { type: 'chat_prompt'; chatId: string; text: string }
  | { type: 'chat_cancel'; chatId: string }
  | { type: 'chat_stop'; chatId: string };

export type ChatNotice = { type: 'chat_event'; chatId: string; event: ChatEvent };
