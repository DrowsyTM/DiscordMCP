import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ImageContent } from '@modelcontextprotocol/sdk/types.js';
import sharp from 'sharp';
import { encodePreview } from '../src/encode.ts';

const budget = 2 * 1024 * 1024;

function solid(background: string, width = 32, height = 24) {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}

async function preview(frames: Buffer[], remaining = budget) {
  const result = await encodePreview(frames, remaining);
  assert.ok(result);
  return result;
}

async function decode(block: ImageContent) {
  assert.equal(block.type, 'image');
  const image = sharp(Buffer.from(block.data, 'base64'));
  assert.equal(block.mimeType, `image/${(await image.metadata()).format}`);
  const { data, info: { width, height } } = await image.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return {
    width, height,
    pixel(x: number, y: number) {
      const offset = (y * width + x) * 3;
      return [...data.subarray(offset, offset + 3)];
    },
  };
}

test('a still at the edge limit preserves the exact screenshot bytes', async () => {
  const frame = await sharp(await solid('red', 1280, 8)).png({ compressionLevel: 0 }).toBuffer();
  const data = frame.toString('base64');
  assert.deepEqual(await preview([frame], data.length), {
    block: { type: 'image', data, mimeType: 'image/png' }, frameCount: 1,
  });
});

test('a non-PNG frame cannot pass through with a PNG label', async () => {
  const jpeg = await sharp(await solid('blue')).jpeg().toBuffer();
  const { block } = await preview([jpeg]);
  const image = await decode(block);
  assert.deepEqual([image.width, image.height], [32, 24]);
});

test('a tall attachment fits the longest edge and retains its aspect ratio and color', async () => {
  const { block, frameCount } = await preview([await solid('#123456', 400, 1600)]);
  assert.equal(frameCount, 1);
  assert.equal(block.mimeType, 'image/png');
  const image = await decode(block);
  assert.deepEqual([image.width, image.height], [320, 1280]);
  assert.deepEqual(image.pixel(319, 1279), [18, 52, 86]);
});

test('motion becomes one bounded left-to-right strip, including a return to the first frame', async () => {
  const red = await solid('red', 640, 240);
  const blue = await solid('blue', 640, 240);
  const { block, frameCount } = await preview([red, blue, red]);
  assert.equal(frameCount, 3);
  const image = await decode(block);
  assert.ok(image.width <= 1280);
  assert.deepEqual(image.pixel(210, 80), [255, 0, 0]);
  assert.deepEqual(image.pixel(630, 80), [0, 0, 255]);
  assert.deepEqual(image.pixel(1060, 80), [255, 0, 0]);
});

test('two changing samples stay at their displayed size', async () => {
  const frames = [await solid('red'), await solid('blue')];
  const { block, frameCount } = await preview(frames);
  assert.equal(frameCount, 2);
  const image = await decode(block);
  assert.deepEqual([image.width, image.height], [64, 24]);
  assert.deepEqual(image.pixel(31, 10), [255, 0, 0]);
  assert.deepEqual(image.pixel(32, 10), [0, 0, 255]);
});

test('unchanged pixels with different PNG compression produce a single full-size still', async () => {
  const frame = await solid('blue', 640, 240);
  const other = await sharp(frame).png({ compressionLevel: 0 }).toBuffer();
  const { block, frameCount } = await preview([frame, frame, other]);
  assert.equal(frameCount, 1);
  const image = await decode(block);
  assert.deepEqual([image.width, image.height], [640, 240]);
  assert.deepEqual(image.pixel(300, 100), [0, 0, 255]);
});

test('PNG fits exactly at its base64 size; less space can require JPEG or omission', async () => {
  const pixels = Buffer.alloc(256 * 256 * 3);
  let seed = 1;
  for (let i = 0; i < pixels.length; i++) {
    seed = (seed * 16807) % 2147483647;
    pixels[i] = seed & 255;
  }
  const frame = await sharp(pixels, { raw: { width: 256, height: 256, channels: 3 } }).png().toBuffer();
  const { block: png } = await preview([frame]);
  const exact = await preview([frame], png.data.length);
  assert.equal(exact.block.mimeType, 'image/png');
  assert.equal(exact.block.data.length, png.data.length);

  const remaining = png.data.length - 1;
  const { block: jpeg } = await preview([frame], remaining);
  assert.equal(jpeg.mimeType, 'image/jpeg');
  assert.ok(jpeg.data.length <= remaining);
  const image = await decode(jpeg);
  assert.deepEqual([image.width, image.height], [256, 256]);
  assert.equal(await encodePreview([frame], 100), null);
  assert.equal(await encodePreview([frame], 0), null);
});
