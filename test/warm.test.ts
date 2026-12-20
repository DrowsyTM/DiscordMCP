import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type Browser, type Page } from 'playwright-core';
import sharp from 'sharp';
import { createServer } from '../src/tools.ts';
import { readChannel } from '../src/messages.ts';
import { withDialogs } from '../src/dialogs.ts';
import { fc, cases } from '../test-support/properties.ts';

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
const expected = { ...channel, can_scroll: { older: false, newer: false }, messages: [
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

async function read(html: string, scrollTop = 0) {
  await page.setContent(html);
  if (scrollTop) await page.locator('main [role=group]').evaluate((pane, y) => { pane.scrollTop = y; }, scrollTop);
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

test('property: warm and ordinary reads agree with the visible rows and loaded edges', async () => {
  const row = fc.record({ grouped: fc.boolean(), hidden: fc.boolean(), height: fc.integer({ min: 24, max: 60 }) });
  const side = fc.array(row, { maxLength: 5 });
  await fc.assert(fc.asyncProperty(side, row, side, fc.integer({ min: 40, max: 180 }), fc.nat(39),
    async (above, focus, below, height, inset) => {
      // Position a visible row inside the pane, including partial rows at either edge.
      const rows = [...above, { ...focus, hidden: false }, ...below];
      const extent = rows.reduce((sum, item) => sum + item.height, 0);
      const bottom = Math.max(0, extent - height);
      const top = Math.min(bottom, Math.max(0, above.reduce((sum, item) => sum + item.height, 0) - inset));
      const messages = [];
      let author = 0;
      let y = 0;
      let markup = '';
      for (const [i, item] of rows.entries()) {
        if (!item.grouped) author = i;
        const content = `post ${i}`;
        const name = `user ${author}`;
        if (!item.hidden && y < top + height && y + item.height > top) {
          messages.push({ id: String(i), author: name, content, timestamp: null });
        }
        markup += `<li id="chat-messages-222-${i}" style="height:${item.height}px;opacity:${item.hidden ? 0 : 1}">
          <div role="article" aria-labelledby="message-username-${author}">
            ${author === i ? `<span id="message-username-${i}">${name}</span>` : ''}
            <span id="message-content-${i}">${content}</span>
          </div></li>`;
        y += item.height;
      }
      const html = view.replace(/<li .*<\/ol>/s, `${markup}</ol>`) +
        `<style>ol{margin:0}main [role=group]{height:${height}px;overflow:auto}</style>`;
      const warm = await read(html, top);
      assert.equal(warm.error, undefined, warm.text);
      const snapshot = { ...channel, can_scroll: { older: top > 0, newer: bottom - top > 1 }, messages };
      assert.deepEqual(JSON.parse(warm.text), snapshot);
      const ordinary = await readChannel(page, channel, new AbortController().signal);
      assert.deepEqual(ordinary, { ...snapshot, images: warm.images });
    }), cases(32));
});

test('selected posts still include an inline preview and its message reference', async () => {
  const result = await read(view.replace('id="message-accessories-8">', `id="message-accessories-8">
    <div class="imageWrapper_test"><img alt="sample" src="https://media.discordapp.net/attachments/222/8/sample.png"></div>`));
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].type, 'image');
  assert.deepEqual(JSON.parse(result.text), { ...expected, messages: [expected.messages[0], {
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

test('a boundary read sees edits and captures a formerly clipped attachment when it fits', async () => {
  await page.setContent(view.replace('id="message-accessories-8">', `id="message-accessories-8">
    <div class="imageWrapper_test" style="width:16px;overflow:hidden">
      <img alt="sample" src="https://media.discordapp.net/attachments/222/8/sample.png">
    </div>`));
  const args = { ...channel, direction: 'newer' };
  const clipped = await client.callTool({ name: 'scroll_channel', arguments: args });
  assert.ok(!('toolResult' in clipped) && clipped.content[0].type === 'text');
  assert.equal(clipped.content.length, 1);
  assert.deepEqual(JSON.parse(clipped.content[0].text).messages[1].previews, [{ position: 1, omitted: 'outside_view' }]);
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.imageWrapper_test')!.style.width = '64px';
    document.getElementById('message-content-8')!.textContent = 'Edited';
  });
  const visible = await client.callTool({ name: 'scroll_channel', arguments: args });
  assert.ok(!('toolResult' in visible) && visible.content[0].type === 'text');
  assert.equal(visible.content[1].type, 'image');
  assert.deepEqual(JSON.parse(visible.content[0].text).messages[1], {
    ...expected.messages[1], content: 'Edited', media: ['sample'],
    previews: [{ position: 1, block_index: 1, frame_count: 1, kind: 'image' }],
  });
});

test('a selected server reflects sidebar changes and never lists through a blocking dialog', async () => {
  await page.setContent(view);
  const list = () => client.callTool({ name: 'list_channels', arguments: { server_id: '111' } });
  const before = await list();
  assert.ok(!('toolResult' in before) && before.content[0].type === 'text');
  assert.equal(JSON.parse(before.content[0].text).channels.length, 2);
  await page.evaluate(() => {
    document.links[0].hidden = true;
    document.links[1].innerText = 'Renamed';
  });
  const changed = await list();
  assert.ok(!('toolResult' in changed) && changed.content[0].type === 'text');
  assert.deepEqual(JSON.parse(changed.content[0].text).channels, [
    { id: '222', name: 'Renamed', label: 'chat (text channel), Muted', readable: true }
  ]);
  await page.setContent(view + '<div role="alertdialog" aria-label="Verify account">Review</div>');
  const blocked = await list();
  assert.ok(!('toolResult' in blocked) && blocked.content[0].type === 'text');
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /Verify account/);
});

test('a verification dialog inside a shadow root blocks all current-view tools', async () => {
  await page.setContent(view);
  await page.evaluate(() => {
    const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    root.innerHTML = '<div role="alertdialog" aria-label="Verify account">Review</div>';
  });
  for (const [name, args] of [
    ['list_channels', { server_id: channel.server_id }],
    ['read_channel', channel],
    ['scroll_channel', { ...channel, direction: 'newer' }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!('toolResult' in result) && result.content[0].type === 'text');
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /Verify account/);
  }
});

test('scrolling away from a boundary returns the newly visible rows, not the old snapshot', async () => {
  await page.setContent(view + '<style>[role=group]{height:90px;overflow:auto}ol{margin:0}li{height:100px}</style>');
  for (const [direction, id] of [['older', '7'], ['newer', '8'], ['newer', '8'], ['older', '7']]) {
    const result = await client.callTool({ name: 'scroll_channel', arguments: { ...channel, direction } });
    assert.ok(!('toolResult' in result) && result.content[0].type === 'text');
    const messages = JSON.parse(result.content[0].text).messages;
    assert.equal(direction === 'older' ? messages[0].id : messages.at(-1).id, id);
  }
});

// A second step would move message 7 out of view and clip the preview on 8.
const moving = view.replace('</ol>', '<li id="chat-messages-222-9">Third</li></ol>') +
  '<style>[role=group]{height:100px;overflow:auto}ol{margin:0}li{height:100px}</style>';
const newer = () => client.callTool({ name: 'scroll_channel', arguments: { ...channel, direction: 'newer' } });

test('property: reopening a hit after edits and navigation returns current text, context and pixels', async () => {
  const step = fc.record({
    action: fc.constantFrom('stay', 'remount', 'scroll', 'scroll back'),
    photo: fc.constantFrom('none', 'red', 'cyan'),
    radius: fc.integer({ min: 0, max: 1 }),
  });
  const server_id = channel.server_id;
  async function checkHit(content: string, photo: string, radius: number) {
    const result = await client.callTool({ name: 'open_result', arguments: { server_id, message_id: '8', radius } });
    assert.ok(!('toolResult' in result) && result.content[0].type === 'text');
    assert.equal(result.isError, undefined, result.content[0].text);
    const hit = { ...expected.messages[1], content };
    const post = photo === 'none' ? hit : {
      ...hit, media: [photo], previews: [{ position: 1, kind: 'image', block_index: 1, frame_count: 1 }],
    };
    const neighbors = [expected.messages[0], post, { id: '9', author: null, timestamp: null, content: 'Third' }];
    assert.deepEqual(JSON.parse(result.content[0].text), { ...channel, messages: radius ? neighbors : [post] });
    assert.equal(result.content.length, photo === 'none' ? 1 : 2);
    if (photo !== 'none') {
      const image = result.content[1];
      assert.equal(image.type, 'image');
      const rgb = await sharp(Buffer.from(image.data, 'base64')).removeAlpha().raw().toBuffer();
      assert.deepEqual([...rgb.subarray(0, 3)], photo === 'red' ? [255, 0, 0] : [0, 255, 255]);
    }
  }
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 4 }), async steps => {
    await page.setContent(moving + `
      <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true"></div>
      <div id="menu"><div role="option" onclick="document.querySelector('section').hidden=false">Search for Second</div></div>
      <section aria-label="Search Results" hidden><header>1 Result</header>
        <ul id="search-results" role="group"><li role="listitem">
          <div role="button" onclick="document.querySelector('main [role=group]').scrollTop=100">
            <div role="article" id="search-result-8">Second</div>
          </div></li></ul>
      </section>`);
    const search = await client.callTool({ name: 'search_server', arguments: { server_id, query: 'Second' } });
    assert.ok(!('toolResult' in search) && search.content[0].type === 'text');
    assert.equal(search.isError, undefined, search.content[0].text);
    await checkHit('Second', 'none', 0);
    for (const [i, { action, photo, radius }] of steps.entries()) {
      if (action.startsWith('scroll')) {
        const advanced = await newer();
        assert.ok(!('toolResult' in advanced) && !advanced.isError);
      }
      const content = `revision ${i}`;
      await page.evaluate(async ({ action, content, photo }) => {
        const row = document.querySelector('#chat-messages-222-8')!;
        if (action === 'remount') row.replaceWith(row.cloneNode(true));
        document.querySelector('#message-content-8')!.textContent = content;
        const gallery = document.querySelector('#message-accessories-8')!;
        gallery.replaceChildren();
        if (photo !== 'none') {
          const wrapper = document.createElement('div');
          wrapper.className = 'imageWrapper_test';
          const image = new Image();
          image.alt = photo;
          if (photo === 'cyan') image.style.filter = 'invert(1)';
          image.src = 'https://media.discordapp.net/attachments/222/8/photo.png';
          wrapper.append(image);
          gallery.append(wrapper);
          await image.decode();
        }
        if (action === 'scroll back') document.querySelector('main [role=group]')!.scrollTop = 100;
      }, { action, content, photo });
      await checkHit(content, photo, radius);
    }
  }), {
    ...cases(8),
    // Always exercise a changed photo at the same scroll position, then a
    // replacement row without the photo. The remaining histories are generated.
    examples: [[[
      { action: 'stay', photo: 'red', radius: 0 },
      { action: 'scroll back', photo: 'cyan', radius: 1 },
      { action: 'remount', photo: 'none', radius: 0 },
    ]]],
  });
});

test('the current view excludes invisible rows on both snapshot and ordinary reads', async () => {
  const rows = ['opacity:0', 'visibility:hidden', 'height:0;overflow:hidden', 'position:absolute;left:-2000px']
    .map((style, i) => `<li style="${style}" id="chat-messages-222-${10 + i}">Not visible</li>`).join('');
  const result = await read(view.replace('<li id="chat-messages-222-8">', `${rows}<li id="chat-messages-222-8">`));
  assert.deepEqual(JSON.parse(result.text), expected);
  const normal = await readChannel(page, channel, new AbortController().signal);
  assert.deepEqual(normal.messages, expected.messages);
});

test('the visible pane reports available scroll directions without moving it', async () => {
  const first = await read(moving);
  assert.deepEqual(JSON.parse(first.text).can_scroll, { older: false, newer: true });
  const pane = page.locator('[role=group]');
  assert.equal(await pane.evaluate(el => el.scrollTop), 0);
  await pane.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const bottom = await newer();
  assert.ok(!('toolResult' in bottom) && bottom.content[0].type === 'text');
  assert.deepEqual(JSON.parse(bottom.content[0].text).can_scroll, { older: true, newer: false });
});

test('scroll directions reflect the same settled gallery as the returned messages', async () => {
  const pending = '<div class="imageWrapper_test"><div class="loadingOverlay_test">loading</div></div>';
  await page.setContent('<style>ol{margin:0}[role=group]{height:105px;overflow:auto}</style>' +
    view.replace('id="message-accessories-8">', `id="message-accessories-8">${pending}`));
  await page.locator('.imageWrapper_test').evaluate(wrapper => {
    const bounds = wrapper.getBoundingClientRect.bind(wrapper);
    wrapper.getBoundingClientRect = () => {
      wrapper.getBoundingClientRect = bounds;
      requestAnimationFrame(() => {
        wrapper.innerHTML = '<img height="160" alt="settled" src="https://media.discordapp.net/attachments/222/8/photo.png">';
      });
      return bounds();
    };
  });
  const output = await readChannel(page, channel, new AbortController().signal);
  assert.deepEqual(output.messages.at(-1)?.media, ['settled']);
  assert.deepEqual(output.can_scroll, { older: false, newer: true });
});

for (const remount of [false, true]) {
test(`scrolling older moves only the timeline after history prepends (remount: ${remount})`, async () => {
  await page.setContent(moving.replace('>Third</li>',
    '><div id="nested" style="height:95px;overflow:auto"><pre style="height:300px">Third</pre></div></li>'));
  await page.evaluate(async remount => {
    const pane = document.querySelector('[role=group]')!;
    pane.scrollTop = 200;
    document.getElementById('nested')!.scrollTop = 120;
    await new Promise(requestAnimationFrame);
    pane.addEventListener('scroll', () => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const list = document.querySelector('ol')!;
        list.insertAdjacentHTML('afterbegin', '<li id="chat-messages-222-6">Earlier</li>');
        if (remount) {
          const row = document.getElementById('nested')!.closest('li')!;
          const replacement = row.cloneNode(false) as HTMLElement;
          replacement.append(...row.childNodes);
          row.replaceWith(replacement);
          document.getElementById('nested')!.scrollTop = 120;
        }
        pane.scrollTop = 220;
        document.getElementById('message-content-8')!.textContent = 'Loaded';
      }));
    }, { once: true });
  }, remount);
  const result = await client.callTool({ name: 'scroll_channel', arguments: { ...channel, direction: 'older' } });
  assert.ok(!('toolResult' in result) && result.content[0].type === 'text');
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(JSON.parse(result.content[0].text).messages[0].content, 'Loaded');
  assert.equal(await page.locator('#nested').evaluate(el => el.scrollTop), 120);
  assert.equal(await page.locator('[role=group]').evaluate(el => el.scrollTop), 220);
});
}

test('scrolling newer from a message link waits for the replacement row', async t => {
  // The pointer would land on a scrollable code block, not the timeline.
  await page.setContent(moving.replace('>First</div>',
    ' style="height:80px;overflow:auto"><code style="display:block;height:160px">First</code></div>'));
  t.after(() => page.evaluate(() => history.replaceState(null, '', '/channels/111/222')));
  await page.evaluate(() => {
    history.replaceState(null, '', '/channels/111/222/7');
    document.querySelector('[role=group]')!.addEventListener('scroll', () => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.getElementById('chat-messages-222-8')!.outerHTML = '<li id="chat-messages-222-10">Loaded</li>';
      }));
    }, { once: true });
  });
  const result = await newer();
  assert.ok(!('toolResult' in result) && result.content[0].type === 'text');
  assert.deepEqual(JSON.parse(result.content[0].text), { ...channel, can_scroll: { older: true, newer: true }, messages: [
    expected.messages[0], { id: '10', author: null, timestamp: null, content: 'Loaded' },
  ] });
});

test('scrolling waits out Discord’s temporary pointer cover and returns the photo in one step', async () => {
  await page.setContent(moving.replace('id="message-accessories-8">', `id="message-accessories-8">
    <div class="imageWrapper_test"><img alt="sample" src="https://media.discordapp.net/attachments/222/8/sample.png"></div>`));
  await page.locator('[role=group]').evaluate(pane => {
    pane.addEventListener('scroll', () => {
      const cover = document.createElement('div');
      cover.className = 'pointerCover_test';
      cover.style.cssText = 'position:fixed;inset:0;z-index:10';
      pane.append(cover);
      setTimeout(() => cover.remove(), 220);
    }, { once: true });
  });
  const result = await newer();
  assert.ok(!('toolResult' in result) && result.content[0].type === 'text');
  assert.equal(result.content[1].type, 'image');
  assert.deepEqual(JSON.parse(result.content[0].text), { ...channel, can_scroll: { older: true, newer: true }, messages: [expected.messages[0], {
    ...expected.messages[1], media: ['sample'], previews: [{ position: 1, block_index: 1, frame_count: 1, kind: 'image' }],
  }] });
  assert.equal(await page.locator('[role=group]').evaluate(pane => pane.scrollTop), 80);
});

test('a verification dialog appearing during a step blocks the new view without replay', async () => {
  await page.setContent(moving);
  await page.evaluate(() => {
    document.querySelector('[role=group]')!.addEventListener('scroll', () => {
      document.body.insertAdjacentHTML('beforeend', '<div role="alertdialog" aria-label="Verify account">Review</div>');
    }, { once: true });
  });
  const result = await newer();
  assert.ok(!('toolResult' in result) && result.content[0].type === 'text');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Verify account/);
  assert.doesNotMatch(result.content[0].text, /First|Second/);
  assert.equal(await page.locator('[role=group]').evaluate(pane => pane.scrollTop), 80);
});

test('a reverted step reports failure instead of returning the original rows', async () => {
  await page.setContent(moving);
  await page.locator('[role=group]').evaluate(pane => {
    pane.addEventListener('scroll', () => { pane.scrollTop = 0; }, { once: true });
  });
  const result = await newer();
  assert.equal(result.isError, true);
  assert.equal(await page.locator('[role=group]').evaluate(pane => pane.scrollTop), 0);
});

test('a late Nitro offer is dismissed while replacement rows finish mounting', async () => {
  await page.setContent(moving);
  await page.locator('[role=group]').evaluate(pane => {
    pane.addEventListener('scroll', () => {
      document.body.insertAdjacentHTML('beforeend', `<div role="dialog" aria-label="Try Nitro">
        <button aria-label="Dismiss" onclick="this.parentElement.remove()">Dismiss</button></div>`);
      const row = document.getElementById('message-content-8')!;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        row.textContent = 'Loading';
        requestAnimationFrame(() => { row.textContent = 'Loaded'; });
      }));
    }, { once: true });
  });
  const result = await newer();
  assert.ok(!('toolResult' in result) && result.content[0].type === 'text');
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(JSON.parse(result.content[0].text).messages[1].content, 'Loaded');
  assert.equal(await page.locator('[role=dialog]').count(), 0);
  assert.equal(await page.locator('[role=group]').evaluate(pane => pane.scrollTop), 80);
});
