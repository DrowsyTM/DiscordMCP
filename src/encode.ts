import type { ImageContent } from '@modelcontextprotocol/sdk/types.js';
import type SharpFactory from 'sharp';
import type { ResizeOptions } from 'sharp';

const maxEdge = 1280;
const fit: ResizeOptions = { fit: 'inside', withoutEnlargement: true };

// Patchright produces still PNGs. Read IHDR pixel dimensions, not the CSS clip.
const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function fitsPng(frame: Buffer, maxBytes: number) {
  if (frame.length > maxBytes || frame.length < 33) return false;
  if (frame.compare(pngHeader, 0, pngHeader.length, 0, pngHeader.length) !== 0) return false;
  const width = frame.readUInt32BE(16);
  const height = frame.readUInt32BE(20);
  return width > 0 && width <= maxEdge && height > 0 && height <= maxEdge;
}

async function loadSharp() {
  // The platform-specific native encoder is only required for conversion or motion detection.
  try {
    return (await import('sharp')).default;
  } catch (cause) {
    throw Error('Cannot load the image encoder. Run npm ci and reconnect the MCP.', { cause });
  }
}

async function hasMotion(frames: Buffer[], sharp: typeof SharpFactory) {
  function thumbnail(frame: Buffer) {
    return sharp(frame).resize(64, 64, fit).removeAlpha().raw().toBuffer();
  }
  let first: Buffer | undefined;
  for (let i = 1; i < frames.length; i++) {
    if (frames[0].equals(frames[i])) continue;
    first ??= await thumbnail(frames[0]);
    if (!first.equals(await thumbnail(frames[i]))) return true;
  }
  return false;
}

function imageBlock(bytes: Buffer, mimeType: 'image/png' | 'image/jpeg', frameCount: number) {
  return { block: { type: 'image' as const, data: bytes.toString('base64'), mimeType }, frameCount };
}

export async function encodePreview(
  frames: Buffer[], remaining: number
): Promise<{ block: ImageContent; frameCount: number } | null> {
  // Each complete four-character base64 group holds at most three bytes.
  const maxBytes = Math.floor(remaining / 4) * 3;
  if (!maxBytes) return null;
  const first = frames[0];
  const fits = fitsPng(first, maxBytes);
  if (frames.length === 1 && fits) return imageBlock(first, 'image/png', 1);

  const sharp = await loadSharp();
  const frameCount = frames.length > 1 && await hasMotion(frames, sharp) ? frames.length : 1;
  if (frameCount === 1 && fits) return imageBlock(first, 'image/png', 1);
  const image = frameCount === 1 ? sharp(first) : sharp(frames, { join: { across: frameCount } });
  const png = await image.resize(maxEdge, maxEdge, fit).png().toBuffer();
  if (png.length <= maxBytes) return imageBlock(png, 'image/png', frameCount);
  for (const quality of [82, 60]) {
    const jpeg = await sharp(png).jpeg({ quality }).toBuffer();
    if (jpeg.length <= maxBytes) return imageBlock(jpeg, 'image/jpeg', frameCount);
  }
  return null;
}
