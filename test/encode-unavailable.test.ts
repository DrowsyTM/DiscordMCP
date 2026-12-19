import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('a PNG that fits is returned intact even when conversion is unavailable', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'sharp') throw Error('Missing Sharp');
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  // Import only after the hook is active so even eager native imports are intercepted.
  const { encodePreview } = await import('../src/encode.ts');
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const frame = Buffer.from(data, 'base64');
  assert.deepEqual(await encodePreview([frame], data.length), {
    block: { type: 'image', data, mimeType: 'image/png' }, frameCount: 1,
  });
  assert.equal(await encodePreview([frame], 3), null);
  await assert.rejects(encodePreview([frame], data.length - 1), /Cannot load the image encoder\. Run npm ci/);
});
