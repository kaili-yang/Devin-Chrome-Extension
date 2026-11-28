/** Image encoding, and the screenshots kept for upload_image. */

import type { ContentBlock } from '../shared/protocol.js';
import { MAX_BASE64_CHARS } from './image.js';

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function base64ToBlob(data: string, type: string): Blob {
  return new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type });
}

export async function encodeImage(base64Png: string, width: number, height: number): Promise<Extract<ContentBlock, { type: 'image' }>> {
  const bitmap = await createImageBitmap(base64ToBlob(base64Png, 'image/png'));
  const canvas = new OffscreenCanvas(width, height);
  const g = canvas.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  for (let q = 0.8; ; q -= 0.1) {
    const data = await blobToBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: q }));
    if (data.length <= MAX_BASE64_CHARS || q <= 0.3) return { type: 'image', data, mimeType: 'image/jpeg' };
  }
}

export interface StoredImage {
  sessionId: string;
  data: string;
  mimeType: string;
  time: number;
}

export const IMAGE_TTL_MS = 5 * 60_000;
const MAX_IMAGES = 10;
const images = new Map<string, StoredImage>();

/** Keep a screenshot for a few minutes so that upload_image can refer to it. */
export function keepImage(sessionId: string, data: string, mimeType: string): string {
  const id = `img_${crypto.randomUUID().slice(0, 8)}`;
  images.set(id, { sessionId, data, mimeType, time: Date.now() });
  while (images.size > MAX_IMAGES) images.delete(images.keys().next().value!);
  return id;
}

/** Only the session that took a screenshot may use it. */
export function takeImage(sessionId: string, id: string): StoredImage | null {
  const image = images.get(id);
  return image && image.sessionId === sessionId && Date.now() - image.time < IMAGE_TTL_MS ? image : null;
}

export function forgetImages(sessionId: string): void {
  for (const [id, image] of images) if (image.sessionId === sessionId) images.delete(id);
}
