/** Chrome native-messaging framing: 4-byte little-endian length prefix + UTF-8 JSON. */

export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Incremental decoder: feed arbitrary chunks, get back every complete message. */
export class FrameDecoder {
  private parts: Buffer[] = [];
  private size = 0;
  /** Bytes needed before it is worth joining the parts again. */
  private needed = 4;

  push(chunk: Buffer): unknown[] {
    this.parts.push(chunk);
    this.size += chunk.length;
    // A large frame arrives in many pieces; joining on every piece would copy it over and over.
    if (this.size < this.needed) return [];
    let buffer = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts, this.size);
    const messages: unknown[] = [];
    this.needed = 4;
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (length > MAX_FRAME_BYTES) throw new Error(`frame too large: ${length} bytes`);
      if (buffer.length < 4 + length) {
        this.needed = 4 + length;
        break;
      }
      const body = buffer.subarray(4, 4 + length).toString('utf8');
      buffer = buffer.subarray(4 + length);
      messages.push(JSON.parse(body));
    }
    this.parts = buffer.length ? [buffer] : [];
    this.size = buffer.length;
    return messages;
  }
}

/** Subscribe to framed messages on a readable stream. */
export function onFrames(stream: NodeJS.ReadableStream, handler: (message: unknown) => void, onError?: (err: Error) => void): void {
  const decoder = new FrameDecoder();
  stream.on('data', (chunk: Buffer) => {
    let messages: unknown[];
    try {
      messages = decoder.push(chunk);
    } catch (err) {
      onError?.(err as Error);
      return;
    }
    for (const m of messages) handler(m);
  });
}
