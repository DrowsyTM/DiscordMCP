import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type Browser, type Page } from 'playwright-core';
import sharp from 'sharp';
import { createServer } from '../src/tools.ts';
import { readChannel } from '../src/messages.ts';
import { withDialogs } from '../src/dialogs.ts';

const client = new Client({ name: 'warm-test', version: '1' });
const channel = { server_id: '111', channel_id: '222' };
const view = `<div role="tree" data-list-id="guildsnav"><div data-dnd-name="Server">
  <div role="treeitem" data-list-item-id="guildsnav___111" aria-selected="true">Server</div>
</div></div><nav aria-label="Server (server)"><div id="channels">
  <a href="/channels/111/333" aria-label="other (text channel)">other</a>
  <a href="/channels/111/222" aria-label="chat (text channel), Muted" aria-current="page">chat</a>
</div></nav><main><div role="group"><ol data-list-id="chat-messages">
  <li id="chat-messages-222-7"><div role="article"><span id="message-username-7">Jo</span>
    <div id="message-content-7">First</div></div></li>
  <li id="chat-messages-222-8"><div role="article" aria-labelledby="message-username-7">
    <div id="message-content-8">Second</div><div id="message-accessories-8"></div></div></li>
</ol></div></main>`;
const expected = { ...channel, messages: [
  { id: '7', author: 'Jo', timestamp: null, content: 'First' },
  { id: '8', author: 'Jo', timestamp: null, content: 'Second' },
] };
let browser: Browser;
let page: Page;

before(async () => {
  browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  page = await browser.newPage();
  page.setDefaultTimeout(1800);
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).png().toBuffer();
  await page.route('**/*', route => route.request().resourceType() === 'image'
    ? route.fulfill({ contentType: 'image/png', body: png })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('https://discord.com/channels/111/222');
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await createServer(run => run(page)).connect(remote);
  await client.connect(local);
});

after(async () => {
  await client.close();
  await browser?.close();
});

async function read(html: string) {
  await page.setContent(html);
  const result = await client.callTool({ name: 'read_channel', arguments: channel });
  assert.ok(!('toolResult' in result));
  const first = result.content[0];
  assert.equal(first.type, 'text');
  return { error: result.isError, text: first.text, images: result.content.slice(1) };
}

test('selected and newly opened channels yield the same ordered, grouped messages', async () => {
  const current = await read(view);
  assert.deepEqual(JSON.parse(current.text), expected);
  const switched = await read(view.replace('aria-current="page"', '').replaceAll('chat-messages-222-', 'chat-messages-333-') + `<script>
    const [other, chat] = document.links;
    other.setAttribute('aria-current', 'page');
    chat.onclick = e => {
      e.preventDefault();
      other.removeAttribute('aria-current');
      chat.setAttribute('aria-current', 'page');
      for (const row of document.querySelectorAll('li')) row.id = row.id.replace('333', '222');
    };
  </script>`);
  assert.deepEqual(switched, current);
  await assert.rejects(readChannel(page, channel, AbortSignal.abort()), { name: 'AbortError' });
});

test('selected posts still include an inline preview and its message reference', async () => {
  const result = await read(view.replace('id="message-accessories-8">', `id="message-accessories-8">
    <div class="imageWrapper_test"><img alt="sample" src="https://media.discordapp.net/attachments/222/8/sample.png"></div>`));
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].type, 'image');
  assert.deepEqual(JSON.parse(result.text), { ...channel, messages: [expected.messages[0], {
    ...expected.messages[1], media: ['sample'], previews: [{ position: 1, block_index: 1, frame_count: 1, kind: 'image' }],
  }] });
});

test('current links do not override channel visibility, type, selection or mixed row scope', async () => {
  for (const html of [
    view.replace('chat (text channel)', 'chat (voice channel)'),
    view.replace('aria-current', 'hidden aria-current'),
    view.replace('chat-messages-222-8', 'chat-messages-333-8'),
    view.replace('>other</a>', ' aria-current="page">other</a>'),
  ]) {
    const result = await read(html);
    assert.equal(result.error, true);
    assert.doesNotMatch(result.text, /First|Second/);
  }
});

test('an already selected channel still respects blocking and dismissible dialogs', async () => {
  const blocked = await read(view + '<div role="dialog"><h2>Verify your account</h2></div>');
  assert.equal(blocked.error, true);
  assert.match(blocked.text, /Verify your account/);
  const dismissed = await read(view + `<div role="dialog" aria-label="Try Nitro">
    <button onclick="this.parentElement.remove()">Close</button></div>`);
  assert.deepEqual(JSON.parse(dismissed.text), expected);
  assert.equal(await page.locator('[role=dialog]').count(), 0);
});

test('a promo appearing after the initial dialog check is dismissed before a warm read', async () => {
  await page.setContent(view);
  const result = await withDialogs(page, async () => {
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend',
      `<div role="dialog" aria-label="Try Nitro"><button onclick="this.parentElement.remove()">Close</button></div>`));
    return readChannel(page, channel, new AbortController().signal);
  });
  assert.deepEqual(result.messages, expected.messages);
  assert.equal(await page.locator('[role=dialog]').count(), 0);
});
