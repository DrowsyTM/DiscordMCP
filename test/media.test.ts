import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { after, before, test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type Browser, type Page, type PageScreenshotOptions } from 'playwright-core';
import sharp, { type OutputInfo, type Sharp } from 'sharp';
import { z } from 'zod';
import { createServer } from '../src/tools.ts';
import { fc, cases } from '../test-support/properties.ts';

const client = new Client({ name: 'media-test', version: '1' });
const channel = { server_id: '111', channel_id: '222' };
const url = 'https://discord.com/channels/111/222';
const host = 'https://media.discordapp.net';
const attachments = `${host}/attachments/222`;
async function scroll() {
  const result = await client.callTool({ name: 'scroll_channel', arguments: { ...channel, direction: 'newer' } });
  assert.ok(!('toolResult' in result));
  return result;
}
let browser: Browser;
let page: Page;
const requests: string[] = [];

const colors = {
  red: [255, 0, 0], lime: [0, 255, 0], blue: [0, 0, 255],
  yellow: [255, 255, 0], cyan: [0, 255, 255], black: [0, 0, 0],
};

// VP8/WebM served at a GIF player's .mp4 URL. Like the animated GIF below,
// this is twelve 16x16 gray frames at 10 fps, increasing by 20 each frame.
const movie = Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggEY7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmpSrXsYMPQkBNgIxMYXZmNjEuNy4xMDBXQYxMYXZmNjEuNy4xMDAWVK5ryK4BAAAAAAAAP9eBAXPFiJTbJV7JWcWunIEAIrWcg3VuZIiBAIaFVl9WUDiDgQEj44OEBfXhAOCQsIEQuoEQmoECVbCEVbmBARJUw2fXc3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2MS43LjEwMHNzsmPAi2PFiJTbJV7JWcWuZ8ihRaOHRU5DT0RFUkSHlExhdmM2MS4xOS4xMDEgbGlidnB4H0O2dUEs54EAo6OBAACAEAIAnQEqEAAQAABHCIWFiIWEiAICAAwNYAD+/6tQgKOYgQBkALEBAAUQrAAYADAoL/QAIAD+2xAAo5iBAMgAsQEABRCsABgAMCgv9AAgAP7bEACjmIEBLACxAQAFEKwAGAAwKC/0ACAA/t0QAKOYgQGQALEBAAUQrAAYADAoL/QAIAD+2xAAo5iBAfQAsQEABRCsABgAMCgv9AAgAP7bEACjmIECWACxAQAFEKwAGAAwKC/0ACAA/tsQAKOYgQK8ALEBAAUQEBRgAMCgv9AAEAD+8WkAo5iBAyAAsQEABRCsABgAMCgv9AAgAP7bEACjmIEDhACxAQAFEKwAGAAwKC/0ACAA/t0QAKOYgQPoALEBAAUQrAAYADAoL/QAIAD+2xAAH0O2dZ7nggRMo5iBAAAAsQEABRCsABgAMCgv9AAgAP7bEAA=', 'base64');

before(async () => {
  browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  page = await browser.newPage({ viewport: { width: 1600, height: 720 } });
  page.setDefaultTimeout(2500);
  const frames = Buffer.concat(Array.from({ length: 12 }, (_, i) => Buffer.alloc(16 * 16 * 3, 20 * i)));
  const gif = await sharp(frames, { raw: { width: 16, height: 192, pageHeight: 16, channels: 3 } })
    .gif({ delay: 100, loop: 0 }).toBuffer();
  const png: Record<string, Buffer> = {};
  for (const color of Object.keys(colors)) {
    png[`${color}.png`] = await sharp({ create: { width: 16, height: 16, channels: 3, background: color } }).png().toBuffer();
  }
  png['portrait.png'] = await sharp({ create: { width: 287, height: 384, channels: 3, background: 'blue' } }).png().toBuffer();
  await page.route('**/*', route => {
    const target = route.request().url();
    requests.push(target);
    if (target === url) return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    const name = new URL(target).pathname.split('/').at(-1);
    if (name === 'tenor.mp4') return route.fulfill({ contentType: 'video/webm', body: movie });
    if (name === 'motion.gif') return route.fulfill({ contentType: 'image/gif', body: gif });
    if (name && png[name]) return route.fulfill({ contentType: 'image/png', body: png[name] });
    return route.abort();
  });
  await page.goto(url);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await createServer(run => run(page)).connect(remote);
  await client.connect(local);
});

after(async () => {
  await client.close();
  await browser?.close();
});

function row(id: number, tiles: string, text = '') {
  return `<li id="chat-messages-222-${id}"><div role="article">
    <span id="message-username-${id}">Alice</span><div id="message-content-${id}">${text}</div>
    <div id="message-accessories-${id}">${tiles}</div></div></li>`;
}

function tile(id: number, name: string, extra = '') {
  return `<div class="imageWrapper_test"><img alt="${name}" src="${attachments}/${id}/${name}?sig=private">${extra}</div>`;
}

async function show(rows: string, sidebar = '') {
  await page.setContent(`<style>
    main { background: magenta } [role=group] { height: 480px; overflow: auto }
    ol { padding: 0; margin: 0 } li { list-style: none }
    .imageWrapper_test { position: relative; display: inline-block; vertical-align: top }
    img, video { display: block; width: 48px; height: 48px }
  </style><div data-list-item-id="guildsnav___111" aria-selected="true"></div>
  <nav><a aria-current="page" href="/channels/111/222">chat</a></nav>${sidebar}
  <main><div role="group"><ol data-list-id="chat-messages">${rows}</ol></div></main>`);
  await page.locator('main [role=group]').evaluate(el => { el.scrollTop = el.scrollHeight; });
  requests.length = 0;
}

const conversation = z.object({
  messages: z.array(z.object({
    id: z.string(),
    author: z.string().nullable(),
    content: z.string(),
    media: z.array(z.string()).optional(),
    previews: z.array(z.looseObject({
      block_index: z.number().optional(),
      omitted: z.string().optional(),
      kind: z.string().optional(),
    })).optional(),
  })),
});

async function read(count: number) {
  const { content, isError } = await scroll();
  const first = content[0];
  assert.equal(first.type, 'text');
  assert.equal(isError, undefined, first.text);
  assert.equal(content.length, count + 1);
  assert.doesNotMatch(first.text, /sig=private|media\.discordapp\.net/);
  const { messages } = conversation.parse(JSON.parse(first.text));
  const images = new Map<number, { data: Buffer; info: OutputInfo }>();
  for (const { previews = [] } of messages) {
    for (const { block_index } of previews) {
      if (block_index === undefined) continue;
      const block = content[block_index];
      assert.equal(block.type, 'image');
      assert.ok(!first.text.includes(block.data));
      const image: Sharp = sharp(Buffer.from(block.data, 'base64'));
      assert.equal(block.mimeType, `image/${(await image.metadata()).format}`);
      images.set(block_index, await image.removeAlpha().raw().toBuffer({ resolveWithObject: true }));
    }
  }
  assert.equal(images.size, count);
  let size = 0;
  for (let i = 1; i < content.length; i++) {
    const block = content[i];
    assert.equal(block.type, 'image');
    size += block.data.length;
  }
  assert.ok(size <= 2 * 1024 * 1024);
  return { messages, images };
}

const still = (position: number, block_index: number) => ({ position, block_index, kind: 'image', frame_count: 1 });

test('only timeline uploads contribute pixels; labels and posted links survive', async () => {
  const excluded = tile(9, 'lime.png');
  const link = 'https://example.org/post';
  await show(row(10, `<div class="repliedMessage_test">${excluded}</div>
    <div class="embedFull_test">${excluded}</div>
    ${excluded.replace('media.discordapp.net', 'media.discordapp.net.example.org')}
    <img class="avatar_test" src="${host}/avatars/1/lime.png">`,
    `<a href="${link}">${link}</a><img class="emoji" src="${host}/emojis/lime.png" alt=":wave:">`) +
    row(11, tile(1, 'red.png', `<img style="position:absolute;inset:0" src="${attachments}/1/red.png?sig=private" alt="copy">`)),
  `<section aria-label="Search Results"><div id="message-accessories-11">${excluded}</div></section>`);
  const { messages, images } = await read(1);
  assert.deepEqual(messages.map(m => m.id), ['10', '11']);
  assert.equal(messages[0].content.trim(), link);
  assert.ok(messages[0].media?.includes(':wave:'));
  assert.equal(messages[1].content, '');
  assert.equal(messages[1].author, 'Alice');
  assert.ok(messages[1].media?.includes('red.png'));
  assert.deepEqual(messages[1].previews, [still(1, 1)]);
  assert.deepEqual(images.get(1)?.data, Buffer.alloc(48 * 48 * 3, Buffer.from([255, 0, 0])));
  assert.deepEqual(requests, []);
  assert.equal(page.url(), url);
});

test('a transparent link and small corner controls leave the attachment readable', async () => {
  const anchor = '<a class="originalLink_test" style="position:absolute;inset:0;z-index:1"></a>';
  await show(row(10, tile(1, 'blue.png', anchor)));
  assert.deepEqual((await read(1)).messages[0].previews, [still(1, 1)]);
  const button = '<button style="position:absolute;top:0;left:0;width:12px;height:12px;z-index:2">x</button>';
  await show(row(10, tile(1, 'blue.png', anchor + button)));
  const { images } = await read(1);
  assert.deepEqual(images.get(1)?.data.subarray(-3), Buffer.from([0, 0, 255]));
});

test('a different message overlapping even a corner blocks the preview', async () => {
  await show(row(10, tile(1, 'blue.png')));
  await page.locator('img').evaluate(img => {
    const { x, y } = img.getBoundingClientRect();
    const other = document.createElement('div');
    other.setAttribute('role', 'article');
    other.style.cssText = `position:fixed;top:${y}px;left:${x}px;width:8px;height:8px;background:red;pointer-events:none`;
    document.body.append(other);
  });
  assert.equal((await read(0)).messages[0].previews?.[0].omitted, 'hidden');
});

test('a bare timeline row covering a corner blocks the preview without an article role', async () => {
  await show(row(10, tile(1, 'blue.png')));
  await page.locator('img').evaluate(img => {
    const { x, y } = img.getBoundingClientRect();
    const other = document.createElement('li');
    other.id = 'chat-messages-222-11';
    other.style.cssText = `position:fixed;top:${y}px;left:${x}px;width:8px;height:8px;background:red;pointer-events:none`;
    document.querySelector('ol')!.append(other);
  });
  const { messages } = await read(0);
  assert.deepEqual(messages.map(m => m.id), ['10', '11']);
  assert.deepEqual(messages[0].previews, [{ position: 1, omitted: 'hidden' }]);
});

test('fractional mosaic rounding keeps only complete visible pixels', async () => {
  await show(row(10, `<div style="height:47.45px;overflow:hidden">${tile(1, 'blue.png')}</div>`));
  const { images } = await read(1);
  assert.equal(images.get(1)?.info.height, 47);
});

function portrait(height = 350) {
  return `<div class="oneByOneGridSingle_test"><div class="mosaicItem_test"
    style="width:262px;height:${height}px;overflow:hidden">
    <div class="imageWrapper_test" style="width:262px;height:${height}px;overflow:hidden">
      <img style="width:262.984375px;height:351.875px;object-fit:cover" src="${attachments}/1/portrait.png">
    </div>
  </div></div>`;
}

test('a fully visible single mosaic cell returns only its complete pixels despite portrait rounding', async () => {
  await show(row(10, portrait()));
  const image = (await read(1)).images.get(1)!;
  assert.deepEqual([image.info.width, image.info.height], [262, 350]);
  assert.ok(image.data.equals(Buffer.alloc(262 * 350 * 3, Buffer.from([0, 0, 255]))));
});

test('rounding never covers a cropped cell, a real gallery crop, or a hidden portrait', async () => {
  for (const markup of [
    `<div style="height:349.5px;overflow:hidden">${portrait()}</div>`,
    portrait(349),
    portrait().replace('oneByOneGridSingle_test', 'gallery'),
    portrait().replace('width:262.984375px', 'width:262px'),
  ]) {
    await show(row(10, markup));
    assert.equal((await read(0)).messages[0].previews?.[0].omitted, 'outside_view');
  }
  await show(row(10, `<div class="spoilerHidden_test">${portrait()}</div>`));
  assert.equal((await read(0)).messages[0].previews?.[0].omitted, 'hidden');
});

const photo = tile(1, 'blue.png').replace('<img', '<img style="width:390px;height:266px"');

test('a photo clip excludes the surrounding page, including after a document scroll', async () => {
  await show(row(10, photo), '<div style="height:120px"></div><style>body{height:1200px}</style>');
  const blue = Buffer.alloc(390 * 266 * 3, Buffer.from([0, 0, 255]));
  for (const top of [0, 90]) {
    await page.evaluate(y => scrollTo(0, y), top);
    const { images } = await read(1);
    assert.equal(await page.evaluate(() => scrollY), top);
    const image = images.get(1)!;
    assert.deepEqual([image.info.width, image.info.height], [390, 266]);
    assert.ok(image.data.equals(blue));
  }
});

async function captureSession(t: TestContext) {
  await show(row(10, photo));
  const session = await page.context().newCDPSession(page);
  t.mock.method(page.context(), 'newCDPSession', async () => session, { times: 1 });
  return session;
}

test('a photo concealed as Chromium returns its pixels is not released', async t => {
  const session = await captureSession(t);
  const send = session.send.bind(session);
  t.mock.method(session, 'send', async (...args: Parameters<typeof send>) => {
    const result = await send(...args);
    await page.locator('img').evaluate(img => { img.style.visibility = 'hidden'; });
    return result;
  });
  assert.deepEqual((await read(0)).messages[0].previews, [{ position: 1, omitted: 'hidden' }]);
});

test('a shadow dialog appearing during settlement hides only the photo it overlaps', async () => {
  const marker = '<span class="imagePlaceholder_test" style="display:block;height:1px"></span>';
  await show(row(10, photo.replace('</div>', `${marker}</div>`) + tile(2, 'red.png')));
  await page.locator('.imagePlaceholder_test').evaluate(marker => {
    const visible = marker.checkVisibility.bind(marker);
    marker.checkVisibility = options => {
      const { x, y } = document.querySelector('img')!.getBoundingClientRect();
      queueMicrotask(() => {
        marker.remove();
        const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
        const dialog = root.appendChild(document.createElement('div'));
        dialog.setAttribute('role', 'dialog');
        dialog.style.cssText = `position:fixed;top:${y}px;left:${x}px;width:8px;height:8px;background:red;pointer-events:none`;
      });
      return visible(options);
    };
  });
  const { messages } = await read(1);
  assert.deepEqual(messages[0].previews, [{ position: 1, omitted: 'hidden' }, still(2, 1)]);
});

test('a late dialog in an open shadow root blocks even a corner of a Chromium photo', async t => {
  const session = await captureSession(t);
  const send = session.send.bind(session);
  t.mock.method(session, 'send', async (...args: Parameters<typeof send>) => {
    await page.locator('img').evaluate(img => {
      const { x, y } = img.getBoundingClientRect();
      const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
      const dialog = root.appendChild(document.createElement('div'));
      dialog.setAttribute('role', 'alertdialog');
      dialog.style.cssText = `position:fixed;top:${y}px;left:${x}px;width:8px;height:8px;background:red;pointer-events:none`;
    });
    return send(...args);
  });
  assert.deepEqual((await read(0)).messages[0].previews, [{ position: 1, omitted: 'hidden' }]);
});

test('an oversized Chromium response cannot include adjacent pixels', async t => {
  const session = await captureSession(t);
  const send = session.send.bind(session);
  t.mock.method(session, 'send', () => send('Page.captureScreenshot', {
    clip: { x: 0, y: 0, width: 391, height: 266, scale: 1 }
  }));
  assert.deepEqual((await read(0)).messages[0].previews, [{ position: 1, omitted: 'unavailable' }]);
});

test('a stalled Chromium capture cannot hold the read open', { timeout: 3000 }, async t => {
  const session = await captureSession(t);
  t.mock.method(session, 'send', () => new Promise<never>(() => {}));
  assert.deepEqual((await read(0)).messages[0].previews, [{ position: 1, omitted: 'unavailable' }]);
});

test('a nested gallery crop is not a complete image', async () => {
  await show(row(10, `<div style="width:40px;overflow:hidden">${tile(1, 'blue.png')}</div>`));
  assert.equal((await read(0)).messages[0].previews?.[0].omitted, 'outside_view');
});

test('a hidden first copy cannot displace the visible attachment', async () => {
  await show(row(10, tile(1, 'blue.png').replace('<img', `<img hidden src="${attachments}/1/lime.png"><img`)));
  const { images } = await read(1);
  assert.deepEqual(images.get(1)?.data.subarray(0, 3), Buffer.from([0, 0, 255]));
});

const loading = `<div class="imageWrapper_test" style="width:48px;height:48px"><div class="loadingOverlay_test"></div></div>`;

test('an empty loading wrapper reserves a gallery position but unrelated overlays do not', async () => {
  const ready = tile(2, 'blue.png', '<div class="loadingOverlay_test"></div>');
  await show(row(10, `<div class="mosaicItem_test">${loading}</div>${ready}`) +
    row(11, `<div class="loadingOverlay_test"></div><div class="imageWrapper_test"></div>
      <div class="embedFull_test">${loading}</div>${ready.replace('/attachments/', '/avatars/')}`, 'text'));
  const { messages } = await read(1);
  assert.deepEqual(messages[0].previews, [{ position: 1, omitted: 'unavailable' }, still(2, 1)]);
  assert.equal(messages[1].previews, undefined);
});

test('a selected channel cannot return a captionless loading wrapper as a text-only snapshot', async () => {
  await show(row(10, loading));
  await page.evaluate(() => {
    document.querySelector('[aria-selected]')!.outerHTML = `<div role="tree" data-list-id="guildsnav">
      <div data-dnd-name="Server"><div role="treeitem" data-list-item-id="guildsnav___111" aria-selected="true">Server</div></div>
    </div>`;
    document.querySelector('nav')!.outerHTML = `<nav aria-label="Server (server)"><div id="channels">
      <a href="/channels/111/222" aria-label="chat (text channel)" aria-current="page">chat</a>
    </div></nav>`;
  });
  assert.deepEqual((await read(0)).messages[0].previews, [{ position: 1, omitted: 'unavailable' }]);
});

test('loading wrappers can acquire pixels and labels in place, but not from a replacement tile', async () => {
  await show(row(10, loading + loading));
  await page.evaluate(async src => {
    const image = new Image();
    image.alt = 'arrived';
    image.src = src;
    await image.decode();
    const [first, second] = document.querySelectorAll('.imageWrapper_test');
    const visible = first.checkVisibility.bind(first);
    first.checkVisibility = options => {
      first.checkVisibility = visible;
      queueMicrotask(() => {
        first.append(image);
        const replacement = first.cloneNode(true) as HTMLElement;
        replacement.querySelector('img')!.alt = 'replacement';
        second.replaceWith(replacement);
      });
      return visible(options);
    };
  }, `${attachments}/1/red.png`);
  const { messages, images } = await read(1);
  assert.deepEqual(messages[0].media, ['arrived', 'replacement']);
  assert.deepEqual(messages[0].previews, [still(1, 1), { position: 2, omitted: 'unavailable' }]);
  assert.deepEqual(images.get(1)?.data.subarray(0, 3), Buffer.from([255, 0, 0]));
});

test('unloaded tiles retain their gallery positions and can settle in place', async () => {
  const pending = '<div class="imageWrapper_test"><img class="imagePlaceholder_test"></div>';
  await show(row(10, pending + tile(2, 'blue.png')));
  assert.deepEqual((await read(1)).messages[0].previews, [
    { position: 1, omitted: 'unavailable' }, still(2, 1)
  ]);
  await show(row(10, pending));
  await page.evaluate(src => {
    setTimeout(() => {
      const img = new Image();
      img.src = src;
      const placeholder = document.querySelector('.imagePlaceholder_test');
      if (!placeholder) throw Error('Missing placeholder');
      placeholder.replaceWith(img);
    }, 60);
  }, `${attachments}/1/red.png`);
  const { images } = await read(1);
  assert.deepEqual(images.get(1)?.data.subarray(0, 3), Buffer.from([255, 0, 0]));
});

test('an edit during settling cannot replace pixels or renumber the surviving image', async () => {
  const placeholder = '<span class="imagePlaceholder_test" style="display:block;height:1px"></span>';
  await show(row(10, tile(1, 'blue.png', placeholder) + tile(2, 'red.png') + tile(3, 'lime.png')));
  await page.evaluate(src => {
    // Edit only once settling has observed the original gallery, regardless
    // of how long MCP dispatch and browser startup take.
    const marker = document.querySelector('.imagePlaceholder_test');
    if (!marker) throw Error('Missing placeholder');
    marker.checkVisibility = function (this: Element, options) {
      Reflect.deleteProperty(this, 'checkVisibility');
      const visible = this.checkVisibility(options);
      queueMicrotask(() => {
        const [first, second] = document.querySelectorAll('img');
        if (!first.parentElement) throw Error('Missing image wrapper');
        first.parentElement.remove();
        second.src = src;
      });
      return visible;
    };
  }, `${attachments}/4/blue.png`);
  const { messages, images } = await read(1);
  assert.deepEqual(messages[0].previews, [
    { position: 1, omitted: 'unavailable' }, { position: 2, omitted: 'unavailable' }, still(3, 1)
  ]);
  assert.deepEqual(images.get(1)?.data.subarray(0, 3), Buffer.from([0, 255, 0]));
});

test('an incomplete replacement with intrinsic dimensions is unavailable', async () => {
  const image = await sharp({ create: { width: 400, height: 300, channels: 3, background: 'blue' } })
    .jpeg({ progressive: true }).toBuffer();
  const server = createHttpServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': image.length });
    response.write(image.subarray(0, -10));
  });
  await page.context().grantPermissions(['local-network-access'], { origin: 'https://discord.com' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const local = `http://127.0.0.1:${address.port}/slow.jpg`;
  const pending = `${attachments}/1/loading.jpg`;
  await page.route(pending, route => route.fulfill({ status: 302, headers: { location: local } }), { times: 1 });
  await page.route(local, route => route.continue(), { times: 1 });
  try {
    await show(row(10, tile(1, 'blue.png') + tile(2, 'red.png')));
    await page.locator('img').first().evaluate((el: HTMLImageElement, src) => { el.src = src; }, pending);
    await page.waitForFunction(() => {
      const img = document.querySelector('img');
      if (!img) throw Error('Missing image');
      return !img.complete && img.naturalWidth > 0;
    });
    const { messages } = await read(1);
    assert.deepEqual(messages[0].previews, [{ position: 1, omitted: 'unavailable' }, still(2, 1)]);
  } finally {
    server.closeAllConnections();
    server.close();
    await page.context().clearPermissions();
  }
});

test('minor canvas decoration does not suppress the underlying preview', async () => {
  const anchor = '<a class="originalLink_test" style="position:absolute;inset:0;z-index:1"></a>';
  const canvas = '<canvas class="canvas_test" width="48" height="48" style="position:absolute;inset:0;pointer-events:none;z-index:2"></canvas>';
  await show(row(10, tile(1, 'blue.png', anchor + canvas)));
  await read(1);
  await page.locator('canvas').evaluate((el: HTMLCanvasElement) => {
    const context = el.getContext('2d');
    if (!context) throw Error('Missing canvas context');
    context.fillRect(4, 4, 5, 5);
  });
  const { images } = await read(1);
  assert.deepEqual(images.get(1)?.data.subarray(-3), Buffer.from([0, 0, 255]));
});

test('a crowded gallery spends the cap newest first, in attachment order', async () => {
  await show(row(10, tile(1, 'red.png')) + row(11, tile(2, 'lime.png')) +
    row(12, tile(3, 'red.png') + tile(4, 'blue.png') + tile(5, 'lime.png')));
  const { messages, images } = await read(3);
  for (const earlier of messages.slice(0, 2)) assert.deepEqual(earlier.previews, [{ position: 1, omitted: 'budget' }]);
  assert.deepEqual(messages[2].previews, [still(1, 1), still(2, 2), still(3, 3)]);
  assert.deepEqual([...images.values()].map(({ data }) => [...data.subarray(0, 3)]), [[255, 0, 0], [0, 0, 255], [0, 255, 0]]);
});

test('property: gallery omissions and the cap preserve each photo’s message, position and pixels', async () => {
  const palette = Object.keys(colors) as (keyof typeof colors)[];
  await fc.assert(fc.asyncProperty(
    fc.shuffledSubarray(palette, { minLength: palette.length }),
    fc.shuffledSubarray(['hidden', 'outside_view', 'visible', 'visible'], { minLength: 4 }),
    fc.integer({ min: 1, max: 3 }),
    async (order, states, split) => {
      // In newest-first priority order, the final two photos straddle the cap.
      const photos = order.map((color, i) => {
        const image = tile(palette.indexOf(color) + 1, `${color}.png`);
        const state = states[i] ?? 'visible';
        const html = state === 'hidden' ? `<div style="display:inline-block" class="spoilerHidden_test">${image}</div>`
          : state === 'outside_view' ? `<div style="display:inline-block;width:40px;overflow:hidden">${image}</div>`
          : image;
        return { color, state, html };
      });
      const galleries = [photos.slice(split), photos.slice(0, split)];
      await show(galleries.map((gallery, i) => row(10 + i, gallery.map(p => p.html).join(''))).join(''));
      const { messages, images } = await read(3);
      const winners = photos.filter(p => p.state === 'visible').slice(0, 3);
      assert.deepEqual(messages.map(m => m.id), ['10', '11']);
      for (const [i, gallery] of galleries.entries()) {
        assert.deepEqual(messages[i].previews, gallery.map((photo, j) => {
          const position = j + 1;
          if (photo.state !== 'visible') return { position, omitted: photo.state };
          const block = winners.indexOf(photo) + 1;
          return block ? still(position, block) : { position, omitted: 'budget' };
        }));
      }
      for (const [i, { color }] of winners.entries()) {
        const pixels = Buffer.alloc(48 * 48 * 3, Buffer.from(colors[color]));
        assert.ok(images.get(i + 1)?.data.equals(pixels), `block ${i + 1} should be ${color}`);
      }
    },
  ), cases(8));
});

test('oversized visible images are reduced without changing aspect ratio', async () => {
  await show(row(10, tile(1, 'blue.png').replace('<img', '<img style="width:1440px;height:180px"')));
  const { images } = await read(1);
  const image = images.get(1);
  assert.ok(image);
  const { width, height } = image.info;
  assert.equal(width, 1280);
  assert.equal(height, 160);
});

test('clipped, concealed, covered and broken attachments omit pixels without scrolling', async () => {
  await show(row(10, tile(1, 'red.png') + '<div style="height:325px"></div>') +
    row(11, `<div class="spoilerHidden_test">${tile(2, 'blue.png')}</div>` +
      tile(3, 'lime.png', '<div style="position:absolute;inset:0;background:black"></div>') + tile(4, 'broken.png')));
  const top = () => page.locator('main [role=group]').evaluate(el => el.scrollTop);
  const before = await top();
  const { messages } = await read(0);
  assert.deepEqual(messages[0].previews, [{ position: 1, omitted: 'outside_view' }]);
  assert.ok(messages[1].previews);
  const [spoiler, covered, broken] = messages[1].previews;
  assert.deepEqual(spoiler, { position: 1, omitted: 'hidden' });
  assert.ok(covered.omitted && ['hidden', 'unavailable'].includes(covered.omitted));
  assert.deepEqual(broken, { position: 3, omitted: 'unavailable' });
  assert.equal(await top(), before);
});

// Change the real page immediately after Chromium returns pixels, before the
// reader can accept them. No timer races with screenshot or sampling latency.
function duringCapture(t: TestContext, mutate: () => void) {
  const capture = page.screenshot.bind(page);
  t.mock.method(page, 'screenshot', async (options?: PageScreenshotOptions) => {
    const bytes = await capture(options);
    await page.evaluate(mutate);
    return bytes;
  }, { times: 1 });
}

test('a row moving during capture invalidates the frame', async t => {
  await show(row(10, tile(1, 'motion.gif')));
  duringCapture(t, () => {
    const row = document.querySelector('li');
    if (!row) throw Error('Missing row');
    row.style.transform = 'translateX(80px)';
  });
  const { messages } = await read(0);
  assert.deepEqual(messages[0].previews, [{ position: 1, omitted: 'unavailable' }]);
});

test('switching channels mid-capture aborts the entire response', async t => {
  await show(row(10, tile(1, 'blue.png')));
  duringCapture(t, () => {
    const link = document.querySelector<HTMLAnchorElement>('nav a');
    if (!link) throw Error('Missing channel link');
    link.href = '/channels/111/333';
  });
  const result = await scroll();
  assert.equal(result.isError, true);
  assert.deepEqual(result.content.map(block => block.type), ['text']);
  assert.equal(result.content[0].type, 'text');
  assert.doesNotMatch(result.content[0].text, /sig=private/);
});

const video = '<video muted loop preload="auto" src="https://media.discordapp.net/external/123/tenor.mp4"></video>';
const player = `<div class="imageWrapper_test">${video}<span class="gifTag_test"></span></div>`;

test('playing image and video GIFs produce chronological strips without player interaction', async t => {
  const capture = page.screenshot.bind(page);
  const samples: Buffer[][] = [[], []];
  let count = 0;
  t.mock.method(page, 'screenshot', async (options?: PageScreenshotOptions) => {
    const frame = await capture(options);
    samples[count++ % 2].push(frame);
    return frame;
  });
  await show(row(10, tile(1, 'motion.gif') + player));
  await page.locator('video').evaluate(async (el: HTMLVideoElement) => {
    await el.play();
    el.onpause = el.onseeking = () => { el.dataset.touched = 'yes'; };
  });
  const { messages, images } = await read(2);
  for (const position of [1, 2]) {
    assert.deepEqual(messages[0].previews?.[position - 1], { position, block_index: position, kind: 'gif_samples', frame_count: 3 });
    const image = images.get(position);
    assert.ok(image);
    const { data, info } = image;
    assert.equal(info.width, 3 * info.height);
    const originals = await Promise.all(samples[position - 1].map(frame => sharp(frame).removeAlpha().raw().toBuffer()));
    for (let y = 0; y < info.height; y++) {
      const stride = 3 * info.height;
      const expected = Buffer.concat(originals.map(frame => frame.subarray(y * stride, (y + 1) * stride)));
      assert.deepEqual(data.subarray(y * stride * 3, (y + 1) * stride * 3), expected);
    }
  }
  assert.equal(await page.locator('video').evaluate((el: HTMLVideoElement) => !el.paused && !el.dataset.touched), true);
});

test('a GIF starting during the placeholder fade is sampled as motion', async () => {
  await show(row(10, player.replace('</div>', '<span class="imagePlaceholder_test" style="display:block;height:1px"></span></div>')));
  await page.evaluate(() => {
    setTimeout(async () => {
      const video = document.querySelector('video');
      if (!video) throw Error('Missing video');
      await video.play();
      const placeholder = document.querySelector('.imagePlaceholder_test');
      if (!placeholder) throw Error('Missing placeholder');
      placeholder.remove();
    }, 80);
  });
  assert.equal((await read(1)).messages[0].previews?.[0].kind, 'gif_samples');
});

test('a later capture deadline keeps the last validated GIF still', async t => {
  await show(row(10, tile(1, 'motion.gif')));
  const capture = page.screenshot.bind(page);
  let count = 0;
  t.mock.method(page, 'screenshot', async (options?: PageScreenshotOptions) => {
    if (++count > 1) throw Object.assign(new Error('capture deadline'), { name: 'TimeoutError' });
    return capture(options);
  });
  const { messages } = await read(1);
  assert.equal(count, 2);
  assert.deepEqual(messages[0].previews, [{ position: 1, block_index: 1, frame_count: 1, kind: 'gif_still' }]);
});

test('paused players and unchanged GIFs are labeled stills; ordinary video is excluded', async () => {
  await show(row(10, player + tile(1, 'red.png', '<span class="gifTag_test"></span>') +
    `<div class="imageWrapper_test">${video.replace('/external/123/', '/attachments/222/2/')}</div>`));
  await page.waitForFunction(() => [...document.querySelectorAll('video')].every(el => el.readyState >= 2));
  await page.evaluate(() => { for (const el of document.querySelectorAll('video')) el.onplay = () => { el.dataset.touched = 'yes'; }; });
  const { messages } = await read(2);
  assert.deepEqual(messages[0].previews, [1, 2].map(position => ({ position, block_index: position, kind: 'gif_still', frame_count: 1 })));
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('video')].every(el => el.paused && !el.dataset.touched)));
});

test('text-only posts retain a single JSON block', async () => {
  await show(row(10, '', 'hello'));
  const { messages } = await read(0);
  assert.equal(messages[0].content, 'hello');
});
