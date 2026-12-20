import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import sharp from 'sharp';
import { timelineMedia } from '../src/media.ts';
import { openResult, readMessages } from '../src/messages.ts';

let browser: Browser;
let page: Page;

before(async () => {
  browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  page = await browser.newPage();
  const pixel = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).png().toBuffer();
  await page.route('**/*', route => route.request().resourceType() === 'image'
    ? route.fulfill({ contentType: 'image/png', body: pixel })
    : route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('https://discord.com/channels/111/222');
});

after(async () => { await browser?.close(); });

async function show() {
  const src = 'https://media.discordapp.net/attachments/222/1/photo.png';
  await page.setContent(`<style>
    [role=group] { height: 100px; overflow: auto }
    ol { padding: 0; margin: 0 } li { list-style: none; position: relative }
    .imageWrapper_test { display: inline-block; width: 16px; height: 16px }
    .flashOverlay_test { position: absolute; inset: 0; background: red; pointer-events: none }
  </style><div data-list-item-id="guildsnav___111" aria-selected="true"></div>
  <nav><a aria-current="page" href="/channels/111/222">chat</a></nav>
  <section aria-label="Search Results"><li role="listitem"><div role="button"
    onclick="document.querySelector('[role=group]').scrollTop=200">
    <div id="search-result-2">Hit</div></div></li></section>
  <main><div role="group"><ol data-list-id="chat-messages">
    <li id="chat-messages-222-1" style="height:160px"><div id="message-accessories-1">
      <span class="imageWrapper_test"><img alt="loading" class="imagePlaceholder_test" src="${src}"></span>
      <span class="imageWrapper_test"><img alt="photo" src="${src}"></span>
    </div></li>
    <li id="chat-messages-222-2" style="height:40px"><div id="message-content-2">Hit</div><div class="flashOverlay_test"></div></li>
  </ol></div></main>`);
}

async function discover() {
  await show();
  await page.locator('[role=button]').click();
  const list = page.locator('ol');
  const state = await list.evaluateHandle(timelineMedia, '222');
  await list.evaluate(readMessages, { channelId: '222', around: '2', radius: 1, mediaState: state });
  return state;
}

test('a bottom text jump can report exact clipped and placeholder omissions during the flash', async t => {
  const state = await discover();
  t.after(() => state.dispose());
  assert.deepEqual(await state.evaluate(s => s.clippedJump('2', 2500)), [
    { id: '1', position: 1, omitted: 'unavailable' }, { id: '1', position: 2, omitted: 'outside_view' }
  ]);
});

test('a newly mounted neighboring tile invalidates the sampled omissions', async t => {
  const state = await discover();
  t.after(() => state.dispose());
  const result = await state.evaluate(s => {
    requestAnimationFrame(() => {
      const area = document.querySelector('#message-accessories-1')!;
      const tile = area.lastElementChild!.cloneNode(true) as HTMLElement;
      tile.style.cssText = 'position:absolute;left:0;top:120px';
      area.append(tile);
    });
    return s.clippedJump('2', 2500);
  });
  assert.equal(result, undefined);
});

for (const move of ['tile', 'image']) {
test(`an invalidated Jump rereads the hit and neighbor without rebinding a moved ${move}`, async () => {
  await show();
  await page.evaluate(async move => {
    const area = document.querySelector('#message-accessories-1')!;
    const added = area.lastElementChild!.cloneNode(true) as HTMLElement;
    added.style.cssText = 'position:absolute;left:0;top:120px';
    const image = added.querySelector('img')!;
    image.alt = 'new neighbor';
    await image.decode();
    const flash = document.querySelector<HTMLElement>('.flashOverlay_test')!;
    const visible = flash.checkVisibility.bind(flash);
    flash.checkVisibility = options => {
      flash.checkVisibility = visible;
      requestAnimationFrame(() => {
        const hit = document.querySelector('#message-content-2')!;
        hit.textContent = 'Edited hit';
        const gallery = document.createElement('div');
        gallery.id = 'message-accessories-2';
        const moved = area.firstElementChild!;
        moved.querySelector('img')!.className = '';
        if (move === 'tile') gallery.append(moved);
        else {
          const wrapper = moved.cloneNode(false) as HTMLElement;
          wrapper.append(moved.querySelector('img')!);
          gallery.append(wrapper);
        }
        hit.after(gallery);
        const changed = area.querySelector('img')!;
        changed.src += '?changed';
        changed.alt = 'edited neighbor';
        area.append(added);
        flash.remove();
      });
      return visible(options);
    };
  }, move);
  const result = await openResult(page, { server_id: '111', message_id: '2', radius: 1 }, new AbortController().signal);
  const [neighbor, hit] = result.messages;
  assert.equal(hit.content, 'Edited hit');
  assert.deepEqual(neighbor.media, ['edited neighbor', 'new neighbor']);
  assert.deepEqual(neighbor.previews, [
    { position: 1, omitted: 'unavailable' }, { position: 2, omitted: 'unavailable' },
    { position: 3, block_index: 1, kind: 'image', frame_count: 1 }
  ]);
  assert.equal(result.images.length, 1);
  const pixels = await sharp(Buffer.from(result.images[0].data, 'base64')).removeAlpha().raw().toBuffer();
  assert.deepEqual(pixels, Buffer.alloc(16 * 16 * 3, Buffer.from([0, 0, 255])));
});
}

test('widening a text hit returns clipped neighbors while the highlight is still active', async () => {
  await show();
  const args = { server_id: '111', message_id: '2', radius: 0 };
  const signal = new AbortController().signal;
  await openResult(page, args, signal);
  // Exercise a real browser fade against the server's independent settle
  // deadline. Freezing the page clock would also freeze geometry sampling.
  await page.evaluate(() => {
    document.querySelector('#message-content-2')!.textContent = 'Edited';
    const flash = document.querySelector('.flashOverlay_test')!;
    flash.animate([{ opacity: 1 }, { opacity: 0 }], 1500).onfinish = () => flash.remove();
  });
  const result = await openResult(page, { ...args, radius: 3 }, signal);
  assert.equal(await page.locator('.flashOverlay_test').count(), 1);
  assert.equal(result.messages[1].content, 'Edited');
  assert.deepEqual(result.messages[0].previews, [
    { position: 1, omitted: 'unavailable' }, { position: 2, omitted: 'outside_view' }
  ]);
});

async function photoHit(width: number) {
  await show();
  await page.evaluate(width => {
    const row = document.querySelector('#chat-messages-222-2')!;
    const tile = document.querySelector('#message-accessories-1')!.lastElementChild!;
    tile.setAttribute('style', `width:${width}px;overflow:hidden`);
    const area = document.createElement('div');
    area.id = 'message-accessories-2';
    area.append(tile);
    row.querySelector('#message-content-2')!.replaceWith(area);
    row.insertAdjacentHTML('afterend', '<li id="chat-messages-222-3" style="height:140px">Next</li>');
    document.querySelector('[role=button]')!.setAttribute('onclick', `
      document.title+='!';
      document.querySelector('[role=group]').scrollTop=130;
      const flash=document.querySelector('.flashOverlay_test');
      flash.animate([{opacity:1},{opacity:0}],1500).onfinish=()=>flash.remove()`);
    document.title = '';
  }, width);
}

test('a photo cut off by the scrolling pane must wait for its destination', async t => {
  await photoHit(16);
  await page.evaluate(() => { document.querySelector('[role=group]')!.scrollTop = 70; });
  const list = page.locator('ol');
  const state = await list.evaluateHandle(timelineMedia, '222');
  t.after(() => state.dispose());
  await list.evaluate(readMessages, { channelId: '222', around: '2', radius: 0, mediaState: state });
  assert.equal(await state.evaluate(s => s.clippedJump('2', 500)), undefined);
});

test('a tile cropped inside the highlighted photo row can return before the highlight ends', async () => {
  await photoHit(10);
  const result = await openResult(page, { server_id: '111', message_id: '2', radius: 0 }, new AbortController().signal);
  assert.deepEqual(result.messages[0].previews, [{ position: 1, omitted: 'outside_view' }]);
  assert.equal(result.images.length, 0);
  assert.equal(await page.locator('.flashOverlay_test').count(), 1);
  assert.equal(await page.title(), '!');
});

test('a faded highlight before the active one cannot release a tinted photo', async () => {
  await photoHit(16);
  await page.locator('[role=button]').evaluate(button => button.addEventListener('click', () => {
    document.querySelector('ol')!.insertAdjacentHTML('afterbegin', '<div class="flashOverlay_old" style="opacity:0"></div>');
  }));
  const result = await openResult(page, { server_id: '111', message_id: '2', radius: 0 }, new AbortController().signal);
  const pixels = await sharp(Buffer.from(result.images[0].data, 'base64')).removeAlpha().raw().toBuffer();
  assert.deepEqual(pixels, Buffer.alloc(16 * 16 * 3, Buffer.from([0, 0, 255])));
  assert.equal(await page.title(), '!');
});

test('a tile that expands during the jump returns the settled, untinted image without a second click', async () => {
  await photoHit(10);
  await page.evaluate(() => {
    const flash = document.querySelector<HTMLElement>('.flashOverlay_test')!;
    const visible = flash.checkVisibility.bind(flash);
    flash.checkVisibility = options => {
      flash.checkVisibility = visible;
      const wrapper = document.querySelector<HTMLElement>('#message-accessories-2 span')!;
      function expand(width: number) {
        wrapper.style.width = `${width}px`;
        if (width === 16) flash.remove();
        else requestAnimationFrame(() => expand(width + 1));
      }
      requestAnimationFrame(() => expand(11));
      return visible(options);
    };
  });
  const result = await openResult(page, { server_id: '111', message_id: '2', radius: 0 }, new AbortController().signal);
  assert.equal(await page.title(), '!');
  assert.deepEqual(result.messages[0].previews, [{ position: 1, block_index: 1, kind: 'image', frame_count: 1 }]);
  const pixels = await sharp(Buffer.from(result.images[0].data, 'base64')).removeAlpha().raw().toBuffer();
  assert.deepEqual(pixels, Buffer.alloc(16 * 16 * 3, Buffer.from([0, 0, 255])));
});

test('a sibling highlight identifies only the row whose bounds it covers exactly', async t => {
  const state = await discover();
  t.after(() => state.dispose());
  await page.locator('#chat-messages-222-2').evaluate(row => {
    const wrapper = document.createElement('div');
    wrapper.style.position = 'relative';
    row.before(wrapper);
    wrapper.append(row, row.querySelector('.flashOverlay_test')!);
  });
  assert.deepEqual(await state.evaluate(s => s.clippedJump('2', 2500)), [
    { id: '1', position: 1, omitted: 'unavailable' }, { id: '1', position: 2, omitted: 'outside_view' }
  ]);
  await page.locator('.flashOverlay_test').evaluate(el => { el.style.transform = 'translateY(-10px)'; });
  assert.equal(await state.evaluate(s => s.clippedJump('2', 2500)), undefined);
});

test('an unrelated flash, a moving hit or a changing placeholder cannot prove the final view', async t => {
  const state = await discover();
  t.after(() => state.dispose());
  await page.locator('.flashOverlay_test').evaluate(el => { el.style.transform = 'translateY(-50px)'; });
  assert.equal(await state.evaluate(s => s.clippedJump('2', 2500)), undefined);
  assert.equal(await state.evaluate(s => {
    document.querySelector<HTMLElement>('.flashOverlay_test')!.style.transform = '';
    requestAnimationFrame(() => { document.querySelector('li[id] + li')!.setAttribute('style', 'height:40px;left:2px;width:90%'); });
    return s.clippedJump('2', 2500);
  }), undefined);
  assert.equal(await state.evaluate(s => {
    requestAnimationFrame(() => requestAnimationFrame(() => { document.querySelector('img')!.className = ''; }));
    return s.clippedJump('2', 2500);
  }), undefined);
});

test('a delayed scroll revealing a loaded neighbor returns the settled preview, not the flash', async () => {
  await show();
  await page.evaluate(() => {
    // Start the transition on the first observation of the flash, not on a wall-clock timer.
    const flash = document.querySelector<HTMLElement>('.flashOverlay_test')!;
    const visible = flash.checkVisibility.bind(flash);
    flash.checkVisibility = options => {
      flash.checkVisibility = visible;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        document.querySelector('[role=group]')!.scrollTop = 0;
        document.querySelector('img')!.className = '';
        flash.style.transform = 'translateY(-160px)';
        requestAnimationFrame(() => flash.remove());
      }));
      return visible(options);
    };
  });
  const result = await openResult(page, { server_id: '111', message_id: '2', radius: 1 }, new AbortController().signal);
  assert.deepEqual(result.messages[0].previews, [
    { position: 1, block_index: 1, kind: 'image', frame_count: 1 },
    { position: 2, block_index: 2, kind: 'image', frame_count: 1 }
  ]);
  for (const image of result.images) {
    const pixels = await sharp(Buffer.from(image.data, 'base64')).removeAlpha().raw().toBuffer();
    assert.deepEqual(pixels, Buffer.alloc(16 * 16 * 3, Buffer.from([0, 0, 255])));
  }
});

test('a hit above newer posts cannot settle just because the old view is at the bottom', async t => {
  const state = await discover();
  t.after(() => state.dispose());
  await page.locator('ol').evaluate(list => {
    list.insertAdjacentHTML('beforeend', '<li id="chat-messages-222-3" style="height:40px">Newer</li>');
    list.parentElement!.scrollTop = list.scrollHeight;
  });
  assert.equal(await state.evaluate(s => s.clippedJump('2', 2500)), undefined);
});
