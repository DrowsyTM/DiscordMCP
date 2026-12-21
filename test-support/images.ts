import type { TestContext } from 'node:test';
import type { Page, PageScreenshotOptions } from 'patchright-core';
import sharp from 'sharp';

export function solid(background: string, width = 32, height = 24) {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}

export async function openChannel(page: Page, image: Buffer) {
  await page.route('**/*', route => route.request().resourceType() === 'image'
    ? route.fulfill({ contentType: 'image/png', body: image })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('https://discord.com/channels/111/222');
}

// Change the page after Chromium returns pixels but before the reader can accept them.
export function duringCapture(t: TestContext, page: Page, mutate: () => Promise<void>) {
  const capture = page.screenshot.bind(page);
  t.mock.method(page, 'screenshot', async (options?: PageScreenshotOptions) => {
    const bytes = await capture(options);
    await mutate();
    return bytes;
  }, { times: 1 });
}
