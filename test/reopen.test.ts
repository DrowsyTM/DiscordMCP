import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page, type PageScreenshotOptions } from 'playwright-core';
import sharp from 'sharp';
import { forgetJump, openResult, scrollChannel } from '../src/messages.ts';

let browser: Browser;
let page: Page;
const signal = new AbortController().signal;
const open = (radius = 0, message_id = '1') => openResult(page, { server_id: '111', message_id, radius }, signal);

before(async () => {
  browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  page = await browser.newPage();
  const pixel = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).png().toBuffer();
  await page.route('**/*', route => route.request().resourceType() === 'image'
    ? route.fulfill({ contentType: 'image/png', body: pixel })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('https://discord.com/channels/111/222');
});

after(async () => { await browser?.close(); });

async function show(media = '') {
  await page.setContent(`<title></title>
    <div data-list-item-id="guildsnav___111" aria-selected="true">Server</div>
    <nav><a aria-current="page" href="/channels/111/222">chat</a></nav>
    <section aria-label="Search Results"><ul id="search-results" role="group">
      ${[1, 2].map(id => `<li role="listitem"><div role="button" onclick="document.title+='${id}';document.querySelector('main div').scrollTop=0">
        <div role="article" id="search-result-${id}">Hit</div></div></li>`).join('')}
    </ul></section>
    <main><div role="group" style="height:200px;overflow:auto"><ol data-list-id="chat-messages">
      <li id="chat-messages-222-1"><div id="message-content-1">First</div>${media}</li>
      <li id="chat-messages-222-2" style="height:500px">Next</li>
    </ol></div></main>`);
}

test('widening a settled jump rereads edited text and waits for fresh media without clicking again', async () => {
  await show(`<div id="message-accessories-1"><div class="imageWrapper_test">
    <img width="32" height="32" src="https://media.discordapp.net/attachments/222/1/photo.png"></div></div>`);
  const first = await open();
  assert.equal(first.images.length, 1);
  await page.evaluate(() => {
    document.querySelector('#message-content-1')!.textContent = 'Edited';
    const image = document.querySelector('img')!;
    const source = image.src;
    image.removeAttribute('src');
    const flash = document.createElement('div');
    flash.className = 'flashOverlay_test';
    flash.style.cssText = 'position:fixed;inset:0;background:black';
    document.querySelector('ol')!.append(flash);
    // Model Discord's asynchronous paint and later attachment load in Edge.
    setTimeout(() => flash.remove(), 120);
    setTimeout(() => { image.style.filter = 'invert(1)'; image.src = source; }, 240);
  });
  const wide = await open(1);
  assert.deepEqual(wide.messages.map(m => m.content), ['Edited', 'Next']);
  assert.equal(wide.images.length, 1);
  assert.notEqual(wide.images[0].data, first.images[0].data);
  assert.equal(await page.title(), '1');
});

test('rereading a photo leaves the search panel alone until another Jump is needed', async () => {
  await show(`<div id="message-accessories-1"><div class="imageWrapper_test">
    <img src="https://media.discordapp.net/attachments/222/1/photo.png"></div></div>`);
  const panel = page.locator('#search-results');
  await panel.evaluate(list => {
    list.style.cssText = 'height:60px;overflow:auto';
    list.lastElementChild!.setAttribute('style', 'margin-top:300px');
  });
  const first = await open();
  await panel.evaluate(list => { list.scrollTop = list.scrollHeight; });
  const away = await panel.evaluate(list => list.scrollTop);
  assert.ok(away > 60);
  const repeat = await open();
  assert.deepEqual(repeat.images, first.images);
  assert.equal(await panel.evaluate(list => list.scrollTop), away);
  assert.equal(await page.title(), '1');
  await page.locator('#search-result-1').evaluate(hit => hit.replaceWith(hit.cloneNode(true)));
  assert.equal((await open()).images.length, 1);
  assert.ok(await panel.evaluate(list => list.scrollTop) < 60);
  assert.equal(await page.title(), '11');
});

test('replaced nodes, moved rows, scrolling back and selecting another hit require new jumps', async () => {
  await show();
  await open();
  await open();
  assert.equal(await page.title(), '1');
  for (const selector of ['#search-result-1', '#chat-messages-222-1']) {
    await page.locator(selector).evaluate(el => el.replaceWith(el.cloneNode(true)));
    await open();
  }
  assert.equal(await page.title(), '111');
  await page.locator('main').evaluate(el => { el.style.paddingTop = '5px'; });
  await open();
  assert.equal(await page.title(), '1111');
  await scrollChannel(page, { server_id: '111', channel_id: '222', direction: 'newer' }, signal);
  await page.locator('main div').first().evaluate(el => { el.scrollTop = 0; });
  await open();
  assert.equal(await page.title(), '11111');
  await open(0, '2');
  await open();
  assert.equal(await page.title(), '1111121');
});

test('a repeat cannot bypass cancellation, server scope or a channel switch', async () => {
  await show();
  await open();
  const args = { server_id: '111', message_id: '1', radius: 0 };
  await assert.rejects(openResult(page, args, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(await page.title(), '1');
  await page.locator('nav a').evaluate(el => { el.setAttribute('href', '/channels/111/333'); });
  await page.locator('#search-result-1').evaluate(el => {
    el.parentElement!.addEventListener('click', () => { document.links[0].href = '/channels/111/222'; });
  });
  await open();
  assert.equal(await page.title(), '11');
  await page.locator('[aria-selected]').evaluate(el => { el.setAttribute('aria-selected', 'false'); });
  await assert.rejects(open(), /requested server/);
  assert.equal(await page.title(), '11');
});

test('scrolling during the initial screenshot cannot become the remembered position', async t => {
  await show(`<div id="message-accessories-1"><div class="imageWrapper_test">
    <img width="32" height="32" src="https://media.discordapp.net/attachments/222/1/photo.png"></div></div>`);
  const capture = page.screenshot.bind(page);
  t.mock.method(page, 'screenshot', async (options?: PageScreenshotOptions) => {
    const frame = await capture(options);
    await page.locator('main [role=group]').evaluate(el => { el.scrollTop = 45; });
    return frame;
  }, { times: 1 });
  await open();
  assert.equal((await open()).images.length, 1);
  assert.equal(await page.title(), '11');
});

test('a narrower viewing area invalidates a partially visible hit', async () => {
  await show();
  await open();
  await page.locator('main [role=group]').evaluate(el => { (el as HTMLElement).style.height = '25px'; });
  await open();
  assert.equal(await page.title(), '11');
});

test('a new document can discard a jump before its blocking script loads', async () => {
  await show();
  await open();
  const loading = Promise.withResolvers<void>();
  await page.route('**/block.js', async route => {
    await loading.promise;
    await route.fulfill({ contentType: 'text/javascript', body: '' });
  });
  await page.route('**/reloaded', route => route.fulfill({ contentType: 'text/html', body: '<script src="/block.js"></script>' }));
  try {
    await page.goto('https://discord.com/reloaded', { waitUntil: 'commit' });
    await forgetJump(page);
  } finally {
    loading.resolve();
    await page.waitForLoadState('domcontentloaded');
    await page.unroute('**/block.js');
    await page.goto('https://discord.com/channels/111/222');
  }
  await show();
  await open();
  assert.equal(await page.title(), '1');
});
