/** gif_creator: collect a screenshot after each action, then draw what happened on top and encode a GIF. */

import { GIFEncoder, applyPalette, quantize } from 'gifenc';
import { ToolError } from './errors.js';
import { base64ToBlob, blobToBase64 } from './media.js';

export interface Point {
  x: number;
  y: number;
}

export interface Frame {
  data: string;
  /** CSS size of the viewport, which click and drag positions refer to. */
  cssWidth: number;
  cssHeight: number;
  label: string;
  click?: Point;
  drag?: [Point, Point];
}

export interface GifOptions {
  showClickIndicators?: boolean;
  showDragPaths?: boolean;
  showActionLabels?: boolean;
  showProgressBar?: boolean;
  showWatermark?: boolean;
  /** 1-30, lower is better. */
  quality?: number;
}

export const MAX_FRAMES = 60;
const MAX_WIDTH = 800;
const FRAME_MS = 900;

interface Recording {
  active: boolean;
  frames: Frame[];
}

/** One recording per session (a session is one tab group). Kept in memory only. */
const recordings = new Map<string, Recording>();

export const isRecording = (sessionId: string) => recordings.get(sessionId)?.active ?? false;

export function startRecording(sessionId: string): void {
  const r = recordings.get(sessionId) ?? { active: false, frames: [] };
  r.active = true;
  recordings.set(sessionId, r);
}

export function stopRecording(sessionId: string): number {
  const r = recordings.get(sessionId);
  if (r) r.active = false;
  return r?.frames.length ?? 0;
}

export const clearRecording = (sessionId: string) => void recordings.delete(sessionId);

export function addFrame(sessionId: string, frame: Frame): void {
  const r = recordings.get(sessionId);
  if (!r?.active) return;
  r.frames.push(frame);
  if (r.frames.length > MAX_FRAMES) r.frames.shift();
}

export const framesOf = (sessionId: string): Frame[] => recordings.get(sessionId)?.frames ?? [];

function draw(g: OffscreenCanvasRenderingContext2D, frame: Frame, scale: number, index: number, count: number, options: GifOptions) {
  const { width, height } = g.canvas;
  const accent = '#1a73e8';
  if (frame.drag && options.showDragPaths !== false) {
    const [a, b] = frame.drag.map((p) => ({ x: p.x * scale, y: p.y * scale })) as [Point, Point];
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    g.strokeStyle = g.fillStyle = '#d93025';
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(a.x, a.y);
    g.lineTo(b.x, b.y);
    g.stroke();
    g.beginPath();
    g.moveTo(b.x, b.y);
    for (const turn of [-0.45, 0.45]) g.lineTo(b.x - 14 * Math.cos(angle + turn), b.y - 14 * Math.sin(angle + turn));
    g.fill();
  }
  if (frame.click && options.showClickIndicators !== false) {
    g.beginPath();
    g.arc(frame.click.x * scale, frame.click.y * scale, 14, 0, Math.PI * 2);
    g.fillStyle = 'rgb(26 115 232 / 30%)';
    g.fill();
    g.strokeStyle = accent;
    g.lineWidth = 3;
    g.stroke();
  }
  g.font = '13px system-ui, sans-serif';
  g.textBaseline = 'middle';
  if (options.showActionLabels !== false && frame.label) {
    const text = frame.label.slice(0, 90);
    g.fillStyle = 'rgb(0 0 0 / 78%)';
    g.fillRect(8, height - 38, g.measureText(text).width + 16, 24);
    g.fillStyle = '#fff';
    g.fillText(text, 16, height - 26);
  }
  if (options.showWatermark !== false) {
    const mark = 'Devin Chrome Extension';
    const w = g.measureText(mark).width + 12;
    g.fillStyle = 'rgb(0 0 0 / 45%)';
    g.fillRect(width - w - 8, 8, w, 20);
    g.fillStyle = '#fff';
    g.fillText(mark, width - w - 2, 18);
  }
  if (options.showProgressBar !== false) {
    g.fillStyle = accent;
    g.fillRect(0, height - 4, (width * (index + 1)) / count, 4);
  }
}

export async function renderGif(sessionId: string, options: GifOptions): Promise<{ data: string; frames: number; width: number; height: number }> {
  const frames = framesOf(sessionId);
  if (!frames.length) throw new ToolError('Nothing was recorded. Call start_recording, then take screenshots and actions.');
  const width = Math.min(MAX_WIDTH, frames[0]!.cssWidth);
  const height = Math.round((frames[0]!.cssHeight * width) / frames[0]!.cssWidth);
  const canvas = new OffscreenCanvas(width, height);
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  const gif = GIFEncoder();
  const colors = (options.quality ?? 10) <= 10 ? 256 : (options.quality ?? 10) <= 20 ? 128 : 64;
  for (const [i, frame] of frames.entries()) {
    const bitmap = await createImageBitmap(base64ToBlob(frame.data, 'image/jpeg'));
    g.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    draw(g, frame, width / frame.cssWidth, i, frames.length, options);
    const { data } = g.getImageData(0, 0, width, height);
    const palette = quantize(data, colors);
    gif.writeFrame(applyPalette(data, palette), width, height, { palette, delay: i === frames.length - 1 ? FRAME_MS * 2 : FRAME_MS });
  }
  gif.finish();
  return { data: await blobToBase64(new Blob([gif.bytes() as Uint8Array<ArrayBuffer>])), frames: frames.length, width, height };
}
