import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/tools.js';
import { openResult } from '../src/messages.js';
import sharp from 'sharp';

const serverId = '100000000000000001';
const channelId = '200000000000000002';
const sidebar = `
  <div role="tree" data-list-id="guildsnav">
    <div data-dnd-name="Server"><div role="treeitem" data-list-item-id="guildsnav___${serverId}" aria-selected="true">Server</div></div>
  </div>
  <nav aria-label="Server (server)"><div id="channels"><li data-dnd-name="chat">
    <a href="/channels/${serverId}/${channelId}" aria-label="chat (text channel)">chat</a>
  </li></div></nav>`;
const promo = `<div role="dialog" aria-modal="true" aria-label="Try Nitro">
  <button onclick="document.title='claimed'">Start free trial</button>
  <button aria-label="Close" onclick="this.parentElement.remove()">X</button>
</div>`;
const client = new Client({ name: 'dialog-test', version: '1' });
let browser;
let page;

before(async () => {
  browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  page = await browser.newPage();
  page.setDefaultTimeout(1800);
  // Local HTML only. No Discord session or network access.
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: sidebar }));
  await page.goto('https://discord.com/channels/@me');
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await createServer(() => page).connect(remote);
  await client.connect(local);
});

after(async () => {
  await client.close();
  await browser?.close();
});

test('a Nitro offer closes without claiming it and listing continues in the same call', async () => {
  await page.setContent(sidebar + promo);
  const result = await client.callTool({ name: 'list_servers' });
  assert.deepEqual(JSON.parse(result.content[0].text).servers, [{ id: serverId, name: 'Server' }]);
  assert.equal(await page.locator('[role=dialog]').count(), 0);
  assert.notEqual(await page.title(), 'claimed');
});

test('a promo appearing during navigation does not prevent opening a channel', async () => {
  await page.setContent(`${sidebar}<template>${promo}</template><script>
    const link = document.querySelector('nav a');
    link.onpointerover = () => {
      link.onpointerover = null;
      const overlay = document.querySelector('template').content.cloneNode(true);
      overlay.firstElementChild.style = 'position:fixed;inset:0;background:white';
      document.body.append(overlay);
    };
    link.onclick = e => { e.preventDefault(); link.setAttribute('aria-current','page'); };
  </script><main><div role="group"><ol data-list-id="chat-messages">
    <li id="chat-messages-${channelId}-999">Latest</li>
  </ol></div></main>`);
  const result = await client.callTool({ name: 'read_channel', arguments: {server_id: serverId, channel_id: channelId} });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(JSON.parse(result.content[0].text).messages[0].content, 'Latest');
  assert.equal(await page.locator('[role=dialog]').count(), 0);
});

test('confirmation and verification prompts remain untouched, even if they mention Nitro', async () => {
  for (const heading of ['Confirm Nitro purchase', 'Verify your account', 'Delete message']) {
    await page.setContent(`${sidebar}<div role="dialog"><h2>${heading}</h2><p>Try Nitro for free</p>
      <button onclick="this.parentElement.remove()">Close</button><button>Confirm</button></div>`);
    const result = await client.callTool({ name: 'list_servers' });
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.includes(heading));
    assert.equal(await page.locator('[role=dialog]').count(), 1);
  }
});

test('list_channels distinguishes collapsed, muted and voice channels', async () => {
  await page.setContent(sidebar.replace('</li>', `</li>
    <button aria-label="Social (category)" aria-expanded="false"
      onclick="this.setAttribute('aria-expanded','true');this.nextElementSibling.hidden=false">Social</button>
    <div hidden>
      <a href="/channels/${serverId}/345" aria-label="memespam (text channel), Muted">memespam</a>
      <a href="/channels/${serverId}/456" aria-label="Calls (voice channel)">Calls</a>
    </div>`));
  const list = async expand_categories => {
    const result = await client.callTool({ name: 'list_channels', arguments: { server_id: serverId, expand_categories } });
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  assert.deepEqual((await list(false)).collapsed_categories, ['Social']);
  const expanded = await list(true);
  assert.deepEqual(expanded.collapsed_categories, []);
  assert.deepEqual(expanded.channels.map(c => [c.name, c.readable]), [['chat', true], ['memespam', true], ['Calls', false]]);
});

test('opening an image result activates the result, not the media preview', async () => {
  await page.setContent(sidebar.replace('<a href', '<a aria-current="page" href') + `
    <section aria-label="Search Results"><ul><li role="listitem">
      <div role="button" onclick="document.querySelector('main').hidden=false">
        <div role="article" id="search-result-999">
          <button onclick="event.stopPropagation();document.title='viewer'">View image</button>
        </div>
      </div>
    </li></ul></section>
    <main hidden><div role="group"><ol data-list-id="chat-messages">
      <li id="chat-messages-${channelId}-999">Matched</li>
    </ol></div></main>`);
  const result = await openResult(page, { server_id: serverId, message_id: '999', radius: 0 }, new AbortController().signal);
  assert.equal(result.messages[0].content, 'Matched');
  assert.notEqual(await page.title(), 'viewer');
});

test('search stays text-only; opening a hit gives its gallery priority over newer posts', async () => {
  const pixel = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).png().toBuffer();
  await page.route('https://media.discordapp.net/**', route => route.fulfill({ contentType: 'image/png', body: pixel }));
  const gallery = id => `<div id="message-accessories-${id}">${[1, 2].map(n =>
    `<span class="imageWrapper_test"><img alt="photo" src="https://media.discordapp.net/attachments/${channelId}/${id}${n}/pic.png"></span>`
  ).join('')}</div>`;
  await page.setContent(sidebar.replace('<a href', '<a aria-current="page" href') + `
    <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true"></div>
    <div id="menu"><div role="option" onclick="document.querySelector('section').hidden=false">Search for photo</div></div>
    <section aria-label="Search Results" hidden><header>1 result</header>
      <ul id="search-results" role="group"><li role="listitem"><div role="button">
        <div role="article" id="search-result-991">${gallery(991)}</div>
      </div></li></ul>
    </section>
    <main><div role="group"><ol data-list-id="chat-messages">
      ${[991, 992, 993].map(id => `<li id="chat-messages-${channelId}-${id}"><div role="article">${gallery(id)}</div></li>`).join('')}
      <script>
        // A pending attachment in a neighboring post must not hold up the hit.
        const pending = document.querySelector('#chat-messages-${channelId}-992 img');
        pending.removeAttribute('src');
        const hit = document.querySelector('#chat-messages-${channelId}-991');
        document.querySelector('section [role=button]').onclick = () => {
          const flash = document.createElement('span');
          flash.className = 'flashOverlay_test';
          flash.style.cssText = 'position:absolute;inset:0;background:black';
          hit.style.position = 'relative';
          setTimeout(() => hit.after(flash), 40);
          setTimeout(() => flash.remove(), 160);
        };
      </script>
    </ol></div></main>`);
  const search = await client.callTool({ name: 'search_server', arguments: { server_id: serverId, query: 'photo' } });
  assert.deepEqual(search.content.map(block => block.type), ['text']);
  assert.deepEqual(JSON.parse(search.content[0].text).messages[0].media, ['photo', 'photo']);
  const opened = await client.callTool({ name: 'open_result', arguments: { server_id: serverId, message_id: '991' } });
  assert.deepEqual(opened.content.map(block => block.type), ['text', 'image', 'image', 'image']);
  const [hit, middle, newest] = JSON.parse(opened.content[0].text).messages;
  assert.deepEqual(hit.previews.map(p => [p.position, p.block_index]), [[1, 1], [2, 2]]);
  assert.equal(middle.previews[0].omitted, 'unavailable');
  assert.equal(middle.previews[1].omitted, 'budget');
  assert.equal(newest.previews[0].block_index, 3);
  assert.equal(newest.previews[1].omitted, 'budget');
});
