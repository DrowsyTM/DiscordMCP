import type { ImageContent } from '@modelcontextprotocol/sdk/types.js';
import sharp, { type ResizeOptions } from 'sharp';

const maxEdge = 1280;
const fit: ResizeOptions = { fit: 'inside', withoutEnlargement: true };

function thumbnail(frame: Buffer) {
  return sharp(frame).resize(64, 64, fit).removeAlpha().raw().toBuffer();
}

async function hasMotion(frames: Buffer[]) {
  let first: Buffer | undefined;
  for (let i = 1; i < frames.length; i++) {
    if (frames[0].equals(frames[i])) continue;
    first ??= await thumbnail(frames[0]);
    if (!first.equals(await thumbnail(frames[i]))) return true;
  }
  return false;
}

async function previewPng(frames: Buffer[], frameCount: number, maxBytes: number) {
  const image = frameCount === 1
    ? sharp(frames[0])
    : sharp(frames, { join: { across: frameCount } });
  if (frameCount === 1 && frames[0].length <= maxBytes) {
    const { width, height } = await image.metadata();
    if (Math.max(width, height) <= maxEdge) return frames[0];
  }
  return image.resize(maxEdge, maxEdge, fit).png().toBuffer();
}

export async function encodePreview(
  frames: Buffer[], remaining: number
): Promise<{ block: ImageContent; frameCount: number } | null> {
  // Each complete four-character base64 group holds at most three bytes.
  const maxBytes = Math.floor(remaining / 4) * 3;
  if (!maxBytes) return null;
  const frameCount = await hasMotion(frames) ? frames.length : 1;
  const png = await previewPng(frames, frameCount, maxBytes);
  if (png.length <= maxBytes) {
    return { block: { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }, frameCount };
  }
  for (const quality of [82, 60]) {
    const jpeg = await sharp(png).jpeg({ quality }).toBuffer();
    if (jpeg.length <= maxBytes) {
      return { block: { type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' }, frameCount };
    }
  }
  return null;
}
