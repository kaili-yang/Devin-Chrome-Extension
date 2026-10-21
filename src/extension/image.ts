/** Screenshot sizing: keep images small enough for vision models while staying legible. */

export const MAX_LONG_EDGE = 1456;
export const MAX_PIXELS = 1_150_000;
/** Native messaging is fine with larger frames, but MCP clients and models are not. */
export const MAX_BASE64_CHARS = 1_400_000;

export interface ScreenshotSize {
  width: number;
  height: number;
  /** CSS pixels per screenshot pixel; multiply screenshot coordinates by this to get CSS coordinates. */
  cssPerPixel: number;
}

export function screenshotSize(cssWidth: number, cssHeight: number): ScreenshotSize {
  const s = Math.min(1, MAX_LONG_EDGE / Math.max(cssWidth, cssHeight), Math.sqrt(MAX_PIXELS / (cssWidth * cssHeight)));
  const width = Math.max(1, Math.round(cssWidth * s));
  const height = Math.max(1, Math.round(cssHeight * s));
  return { width, height, cssPerPixel: cssWidth / width };
}

/** Fit an arbitrary image (e.g. a zoomed region at device resolution) inside the same limits. */
export function fitSize(width: number, height: number): { width: number; height: number } {
  const s = Math.min(1, MAX_LONG_EDGE / Math.max(width, height), Math.sqrt(MAX_PIXELS / (width * height)));
  return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
}
