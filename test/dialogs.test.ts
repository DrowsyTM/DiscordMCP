import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Browser, Page } from 'patchright-core';
import { z } from 'zod';
import { openResult } from '../src/messages.ts';
import { launchBrowser, setFixtureTimeouts } from '../test-support/browser.ts';
import { solid } from '../test-support/images.ts';
import { fc, cases } from '../test-support/properties.ts';
import { testClient } from '../test-support/tools.ts';

const serverId = '100000000000000001';
const channelId = '200000000000000002';
const sidebar = `
  <div role="tree" data-list-id="guildsnav">
    <div data-dnd-name="Server"><div role="treeitem" data-list-item-id="guildsnav___${serverId}" aria-selected="true">Server</div></div>
  </div>
  <nav aria-label="Server (server)"><div id="channels"><li data-dnd-name="chat">
    <a href="/channels/${serverId}/${channelId}" aria-label="chat (text channel)">chat</a>
  </li></div></nav>`;
const selectedSidebar = sidebar.replace('<a href', '<a aria-current="page" href');
const promo = `<div role="dialog" aria-modal="true" aria-label="Try Nitro">
  <button onclick="document.title='claimed'">Start free trial</button>
  <button aria-label="Close" onclick="this.parentElement.remove()">X</button>
</div>`;
let browser: Browser;
let page: Page;
const { client, connect, callTool } = testClient('dialog-test', run => run(page));

before(async () => {
  browser = await launchBrowser();
  page = await browser.newPage();
  setFixtureTimeouts(page, 1800);
  // Local HTML only. No Discord session or network access.
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: sidebar }));
  await page.goto('https://discord.com/channels/@me');
  await connect();
});

after(async () => {
  await client.close();
  await browser?.close();
});

test('a Nitro offer closes without claiming it and listing continues in the same call', async () => {
  await page.setContent(sidebar + promo);
  const result = await callTool('list_servers');
  const { servers } = z.object({ servers: z.unknown() }).parse(JSON.parse(result.text));
  assert.deepEqual(servers, [{ id: serverId, name: 'Server' }]);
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
  const result = await callTool('read_channel', { server_id: serverId, channel_id: channelId });
  assert.equal(result.isError, undefined, result.text);
  const { messages } = z.object({ messages: z.array(z.object({ content: z.string() })) }).parse(JSON.parse(result.text));
  assert.equal(messages[0].content, 'Latest');
  assert.equal(await page.locator('[role=dialog]').count(), 0);
});

test('confirmation and verification prompts remain untouched, even if they mention Nitro', async () => {
  for (const heading of ['Confirm Nitro purchase', 'Verify your account', 'Delete message']) {
    await page.setContent(`${sidebar}<div role="dialog"><h2>${heading}</h2><p>Try Nitro for free</p>
      <button onclick="this.parentElement.remove()">Close</button><button>Confirm</button></div>`);
    const result = await callTool('list_servers');
    assert.equal(result.isError, true);
    assert.ok(result.text.includes(heading));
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
  const list = async (expand_categories: boolean) => {
    const result = await callTool('list_channels', { server_id: serverId, expand_categories });
    assert.equal(result.isError, undefined, result.text);
    return z.object({
      collapsed_categories: z.array(z.string()),
      channels: z.array(z.object({ name: z.string(), readable: z.boolean() })),
    }).parse(JSON.parse(result.text));
  };
  assert.deepEqual((await list(false)).collapsed_categories, ['Social']);
  const expanded = await list(true);
  assert.deepEqual(expanded.collapsed_categories, []);
  assert.deepEqual(expanded.channels.map(c => [c.name, c.readable]), [['chat', true], ['memespam', true], ['Calls', false]]);
});

test('opening an image result activates the result, not the media preview', async () => {
  await page.setContent(selectedSidebar + `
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

async function searchPanel(body: string, onSubmit = '') {
  await page.setContent(selectedSidebar + `<title></title>
    <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true"></div>
    <div id="menu"><div role="option">Search for example</div></div>
    <section aria-label="Search Results" hidden>${body}</section>
    <script>
      document.querySelector('[role=option]').onclick = () => {
        document.title += 'S';
        const panel = document.querySelector('section');
        panel.hidden = false;
        ${onSubmit}
      };
    </script>`);
  const result = await callTool('search_server', { server_id: serverId, query: 'example' });
  assert.equal(await page.title(), 'S');
  return result;
}

test('unresolved search filters never submit a broader query and a correction can run immediately', async () => {
  await page.setContent(selectedSidebar + `<title>idle</title>
    <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true"></div>
    <button role="button" onclick="this.previousElementSibling.textContent=''">Clear</button>
    <div id="menu"><div role="option" onclick="document.title='submitted';document.querySelector('section').hidden=false">Search for</div></div>
    <section aria-label="Search Results" hidden><header><span role="status">0 Results</span></header></section>`);
  await page.locator('[role=combobox]').evaluate(field => {
    field.addEventListener('input', () => {
      field.innerHTML = '<div class="searchFilter_test">in:</div><div>work</div>';
    }, { once: true });
  });
  const result = await callTool('search_server', { server_id: serverId, query: 'in:work' });
  assert.equal(result.isError, true);
  assert.match(result.text, /did not resolve/);
  assert.equal(await page.title(), 'idle');
  const correction = await callTool('search_server', { server_id: serverId, query: 'work' });
  assert.equal(correction.isError, undefined, correction.text);
  assert.equal(await page.title(), 'submitted');
  assert.equal(await page.locator('[role=combobox]').innerText(), 'work');
});

test('search waits for native on: and during: date filters before selecting the menu option', async () => {
  for (const date of ['on:', 'during:']) {
    await page.setContent(selectedSidebar + `<title></title>
      <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true"></div>
      <div id="menu"><div role="option">Search for</div></div>
      <section aria-label="Search Results" hidden><header><span role="status">0 Results</span></header></section>
      <script>{
        const field = document.querySelector('[role=combobox]');
        field.oninput = () => setTimeout(() => {
          field.innerHTML = '<span class="searchFilter_test">${date}</span><span class="searchAnswer_test">2026-12-16</span>';
        }, 150);
        document.querySelector('[role=option]').onclick = () => {
          document.title += field.querySelector('.searchAnswer_test') ? 'date' : 'broad';
          document.querySelector('section').hidden = false;
        };
      }</script>`);
    const result = await callTool('search_server', { server_id: serverId, query: `${date}2026-12-16` });
    assert.equal(await page.title(), 'date');
    assert.equal(result.isError, undefined, result.text);
  }
});

test('a resolved date without the requested keyword cannot submit a broader search', async () => {
  await page.setContent(selectedSidebar + `<title>idle</title>
    <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true"></div>
    <div id="menu"><div role="option" onclick="document.title='submitted'">Search for</div></div>`);
  await page.locator('[role=combobox]').evaluate(field => {
    field.addEventListener('input', () => {
      field.innerHTML = '<span class="searchFilter_test">on:</span><span class="searchAnswer_test">2026-12-16</span>';
    });
  });
  const result = await callTool('search_server', { server_id: serverId, query: 'on:2026-12-16 release' });
  assert.equal(result.isError, true);
  assert.equal(await page.title(), 'idle');
});

const nativeQuery = fc.tuple(
  fc.constantFrom('on:', 'during:'),
  fc.constantFrom('has:image', 'has:link', 'pinned:true'),
  fc.constantFrom('release', 'patch', 'version'),
).chain(([date, filter, word]) => fc.record({
  terms: fc.shuffledSubarray([`${date}2026-12-16`, 'in:chat', filter, word, 'notes'], { minLength: 5 }),
  separator: fc.constantFrom(' ', '\u00a0', '  '),
  pending: fc.integer({ min: 0, max: 2 }),
  partial: fc.constantFrom('plain', 'answer', 'keyword'),
  restore: fc.boolean(),
}));

for (const stalled of [false, true]) test(`property: native search ${stalled ? 'recovers from incomplete filters' : 'waits for every chip and keyword'} and preserves manual edits`, async () => {
  await fc.assert(fc.asyncProperty(nativeQuery, async ({ terms, separator, pending, partial, restore }) => {
    const query = terms.join(separator);
    const filters = terms.filter(term => term.includes(':'));
    const search = (query: string) => callTool('search_server', { server_id: serverId, query });
    await page.setContent(selectedSidebar + `<title></title>
      <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true" style="white-space:pre-wrap">my draft</div>
      <button role="button" onclick="this.previousElementSibling.textContent='';document.querySelector('section').hidden=true">Clear</button>
      <div id="menu"><div role="option">Search for</div></div>
      <section aria-label="Search Results" hidden><header><span role="status">0 Results</span></header></section>
      <script>{
        const field = document.querySelector('[role=combobox]');
        document.querySelector('[role=option]').onclick = () => {
          document.title += JSON.stringify([field.textContent.split(/[\\u00a0 ]/),
            [...field.querySelectorAll('.searchAnswer_test')].map(answer => answer.textContent)]);
          document.querySelector('section').hidden = false;
        };
      }</script>`);
    const box = page.locator('[role=combobox]');
    assert.match((await search(query)).text, /unfinished search/);
    assert.equal(await box.innerText(), 'my draft');
    await box.fill('');

    // Leave the pending answer as ordinary text so even an unresolved
    // query can look identical to a complete one in the editor.
    async function render(incomplete: boolean, input = query) {
      await box.evaluate((field, { query, pendingTerm, partial, incomplete }) => {
        field.addEventListener('input', () => {
          if (field.textContent.replaceAll('\u00a0', ' ') !== query.replaceAll('\u00a0', ' ')) return;
          const tokens = field.textContent.split(/[\u00a0 ]/);
          const complete = tokens.map(term => {
            const [operator, answer] = term.split(':');
            return answer ? `<span class="searchFilter_test">${operator}:</span><span class="searchAnswer_test">${answer}</span>` : term;
          });
          const interim = [...complete];
          const index = tokens.indexOf(pendingTerm);
          if (!incomplete && partial === 'keyword') interim.splice(interim.indexOf('notes'), 1);
          else if (partial === 'plain') interim[index] = pendingTerm;
          else interim[index] = interim[index].replace('searchAnswer_test', 'unresolved');
          field.innerHTML = interim.join('\u00a0');
          if (!incomplete) requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
            field.innerHTML = complete.join('\u00a0');
          })));
        }, { once: true });
      }, { query: input, pendingTerm: filters[pending], partial, incomplete });
    }
    if (stalled) {
      const original = query.replace('notes', 'draft');
      await render(true, original);
      const rejected = await search(original);
      assert.equal(rejected.isError, true);
      assert.match(rejected.text, /did not resolve/);
      assert.equal(await page.title(), '');
      assert.equal(await box.innerText(), '');
    }
    await render(false);
    const result = await search(query);
    assert.equal(result.isError, undefined, result.text);
    const submitted = JSON.stringify([query.split(/[\u00a0 ]/), filters.map(term => term.split(':')[1])]);
    assert.equal(await page.title(), submitted);
    await box.fill('my edit');
    if (restore) await box.fill(query);
    assert.match((await search('other')).text, /unfinished search/);
    assert.equal((await box.textContent())?.replaceAll('\u00a0', ' '), restore ? query.replaceAll('\u00a0', ' ') : 'my edit');
    assert.equal(await page.title(), submitted);
  }), cases(stalled ? 3 : 8));
});

test('a search with a nonbreaking separator can be replaced after switching channels in the same server', async () => {
  await page.setContent(selectedSidebar + `<title></title>
    <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true"></div>
    <button role="button" onclick="this.previousElementSibling.textContent=''; document.querySelector('section').remove()">Clear</button>
    <div id="menu"><div role="option">Search for</div></div>`);
  await page.locator('[role=option]').evaluate(option => {
    option.addEventListener('click', () => {
      document.title += 'S';
      document.body.insertAdjacentHTML('beforeend',
        '<section aria-label="Search Results"><header><span role="status">0 Results</span></header></section>');
    });
  });
  for (const query of ['first\u00a0term', 'second']) {
    if (query === 'second') await page.locator('nav a').evaluate(link => {
      link.setAttribute('href', link.getAttribute('href')!.replace(/\/\d+$/, '/55'));
    });
    const result = await callTool('search_server', { server_id: serverId, query });
    assert.equal(result.isError, undefined, result.text);
  }
  assert.equal(await page.title(), 'SS');
});

for (const change of ['edit', 'restore', 'replace']) test(`a manual ${change} invalidates ownership with results open`, async () => {
  await searchPanel('<header><span role="status">0 Results</span></header>');
  const box = page.locator('[role=combobox]');
  await box.evaluate(field => {
    field.insertAdjacentHTML('afterend', `<button role="button" onclick="document.title='cleared'">Clear</button>`);
  });
  if (change === 'replace') await box.evaluate(field => field.replaceWith(field.cloneNode(true)));
  else {
    await box.fill('my next search');
    if (change === 'restore') await box.fill('example');
  }
  const result = await callTool('search_server', { server_id: serverId, query: 'other' });
  assert.match(result.text, /unfinished search/);
  assert.equal(await page.title(), 'S');
  assert.equal(await box.innerText(), change === 'edit' ? 'my next search' : 'example');
});

test('a rejected search preserves manual drafts, user edits and a changed scope', async () => {
  for (const change of ['prefilled', 'edited', 'focus', 'scope']) {
    await page.setContent(selectedSidebar + `<title>idle</title>
      <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true">${change === 'prefilled' ? 'my draft' : ''}</div>
      <button role="button" onclick="this.previousElementSibling.textContent=''">Clear</button>
      <div id="menu"><div role="option" onclick="document.title='submitted'">Search for</div></div>
      <textarea>chat</textarea>`);
    await page.locator('[role=combobox]').evaluate((field, change) => {
      field.addEventListener('input', () => {
        if (change === 'edited') field.textContent = 'my edit';
        if (change === 'focus') document.querySelector('textarea')!.focus();
        if (change === 'scope') document.querySelector('nav a')!.setAttribute('href', '/channels/100000000000000001/55');
      }, { once: true });
    }, change);
    const result = await callTool('search_server', { server_id: serverId, query: 'in:work' });
    assert.equal(result.isError, true);
    assert.equal(await page.title(), 'idle');
    assert.equal(await page.locator('textarea').inputValue(), 'chat');
    assert.equal(await page.locator('[role=combobox]').innerText(),
      change === 'prefilled' ? 'my draft' : change === 'edited' ? 'my edit' : 'in:work');
  }
});

const firstHit = `<div role="article" id="search-result-91">First</div>`;

test('an overlapping call cannot use the tab until the pending search finishes', async () => {
  const pending = searchPanel('<header><span id="pending" role="status">Searching</span></header>');
  const status = page.locator('#pending');
  await status.waitFor();
  const overlapping = await callTool('list_servers');
  await status.evaluate(el => { el.textContent = 'No Results'; });
  const search = await pending;

  assert.equal(overlapping.isError, true);
  assert.match(overlapping.text, /Discord is busy/);
  assert.equal(search.isError, undefined, search.text);
  assert.deepEqual(JSON.parse(search.text), { server_id: serverId, query: 'example', count_label: 'No Results', messages: [] });
  const next = await callTool('list_servers');
  assert.deepEqual(JSON.parse(next.text), { servers: [{ id: serverId, name: 'Server' }] });
});

test('the search page includes image labels mounted one paint after the articles', async () => {
  const result = await searchPanel(`<header>1 Result</header><ul id="search-results" role="group">${firstHit}</ul>`, `
    const article = panel.querySelector('[role=article]');
    article.hidden = true;
    setTimeout(() => {
      requestAnimationFrame(() => {
        article.hidden = false;
        requestAnimationFrame(() => article.insertAdjacentHTML('beforeend',
          '<div id="message-accessories-91"><img width="32" height="32" alt="photo"></div>'));
      });
    }, 80);`);
  assert.equal(result.isError, undefined, result.text);
  assert.deepEqual(result.content.map(block => block.type), ['text']);
  const hits = z.object({ messages: z.array(z.object({ media: z.array(z.string()) })) }).parse(JSON.parse(result.text));
  assert.deepEqual(hits.messages[0].media, ['photo']);
});

test('search waits through a page replacement during the label paint without resubmitting', async () => {
  const result = await searchPanel(`<header>1 Result</header>
    <ul id="search-results" role="group">${firstHit}</ul>`, `
    const list = panel.querySelector('ul');
    // Each transient page is visible for two frames and absent for two.
    // A read that started on a hit must recheck the page after paint.
    let frame = 0;
    function render() {
      if (++frame === 12) {
        list.innerHTML = '<div role="article" id="search-result-92">Settled</div>';
        list.hidden = false;
        return;
      }
      list.hidden = frame % 4 >= 2;
      requestAnimationFrame(render);
    }
    requestAnimationFrame(render);`);
  assert.equal(result.isError, undefined, result.text);
  const hits = z.object({ messages: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(result.text));
  assert.deepEqual(hits.messages, [{ id: '92' }]);
});

test('search waits for the stated hits and excludes zero-size and transparent rows', async () => {
  const result = await searchPanel(`<header>2 Results</header>
    <ul id="search-results" role="group">${firstHit}
    <div role="article" id="search-result-93" style="height:0;overflow:hidden">Collapsed</div>
    <div role="article" id="search-result-94" style="opacity:0">Hidden</div></ul>`, `
    setTimeout(() => panel.querySelector('ul').insertAdjacentHTML('beforeend',
      '<div role="article" id="search-result-92">Second</div>'), 180);`);
  assert.equal(result.isError, undefined, result.text);
  const hits = z.object({ messages: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(result.text));
  assert.deepEqual(hits.messages.map(m => m.id), ['91', '92']);
});

test('a Nitro offer can block search completion until dismissal without a second submission', async () => {
  const result = await searchPanel(`<header>Searching</header>`, `
    const offer = document.createElement('div');
    offer.setAttribute('role', 'dialog');
    offer.innerHTML = '<h2>Try Nitro</h2><button>Dismiss</button>';
    offer.querySelector('button').onclick = () => {
      offer.remove();
      panel.innerHTML = '<header><span role="status">0 Results</span></header>';
    };
    panel.after(offer);`);
  assert.equal(result.isError, undefined, result.text);
  assert.match(result.text, /0 Results/);
});

test('search waits for the rest of a busy page rather than returning its first hit', async () => {
  const result = await searchPanel(`<header>2 Results</header>
    <ul id="search-results" role="group" aria-busy="true">${firstHit}</ul>`, `
    setTimeout(() => {
      const list = panel.querySelector('ul');
      list.insertAdjacentHTML('beforeend', '<div role="article" id="search-result-92">Second</div>');
      list.ariaBusy = 'false';
    }, 180);`);
  assert.equal(result.isError, undefined, result.text);
  const hits = z.object({ messages: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(result.text));
  assert.deepEqual(hits.messages.map(m => m.id), ['91', '92']);
});

test('a visible empty search status does not expose hidden stale articles', async () => {
  const result = await searchPanel(`<header><span role="status">Searching</span></header>
    <ul id="search-results" role="group" hidden>${firstHit}</ul>`, `
    requestAnimationFrame(() => panel.querySelector('[role=status]').textContent = 'No Results');`);
  assert.equal(result.isError, undefined, result.text);
  assert.deepEqual(JSON.parse(result.text), { server_id: serverId, query: 'example', count_label: 'No Results', messages: [] });
  assert.equal((await callTool('open_result', { server_id: serverId, message_id: '91' })).isError, true);
});

test('a blocker or changed channel at result time invalidates the search without resubmitting', async () => {
  const body = `<header>1 Result</header><ul id="search-results" role="group">${firstHit}</ul>`;
  const blocked = await searchPanel(body, `panel.insertAdjacentHTML('afterend', '<div role="dialog" aria-label="Verify account">Review</div>');`);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /Verify account/);
  const moved = await searchPanel(body, `document.querySelector('nav a').href = '/channels/${serverId}/123';`);
  assert.equal(moved.isError, true);
  assert.match(moved.text, /changed channels/);
});

test('search stays text-only; opening a hit gives its gallery priority over newer posts', async () => {
  const pixel = await solid('blue', 32, 32);
  await page.route('https://media.discordapp.net/**', route => route.fulfill({ contentType: 'image/png', body: pixel }));
  const gallery = (id: number) => `<div id="message-accessories-${id}">${[1, 2].map(n =>
    `<span class="imageWrapper_test"><img alt="photo" src="https://media.discordapp.net/attachments/${channelId}/${id}${n}/pic.png"></span>`
  ).join('')}</div>`;
  await page.setContent(selectedSidebar + `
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
  const search = await callTool('search_server', { server_id: serverId, query: 'photo' });
  assert.deepEqual(search.content.map(block => block.type), ['text']);
  const { messages } = z.object({ messages: z.array(z.object({ media: z.array(z.string()) })) }).parse(JSON.parse(search.text));
  assert.deepEqual(messages[0].media, ['photo', 'photo']);
  const opened = await callTool('open_result', { server_id: serverId, message_id: '991' });
  assert.deepEqual(opened.content.map(block => block.type), ['text', 'image', 'image', 'image']);
  const preview = z.object({ position: z.number(), block_index: z.number().optional(), omitted: z.string().optional() });
  const conversation = z.object({ messages: z.array(z.object({ previews: z.array(preview) })) });
  const [hit, middle, newest] = conversation.parse(JSON.parse(opened.text)).messages;
  assert.deepEqual(hit.previews.map(p => [p.position, p.block_index]), [[1, 1], [2, 2]]);
  assert.equal(middle.previews[0].omitted, 'unavailable');
  assert.equal(middle.previews[1].omitted, 'budget');
  assert.equal(newest.previews[0].block_index, 3);
  assert.equal(newest.previews[1].omitted, 'budget');

  // A new browser after idle shutdown has no previous search, even if the
  // restored page happens to contain an identically numbered result.
  const original = page;
  page = await browser.newPage();
  try {
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: sidebar }));
    await page.goto('https://discord.com/channels/@me');
    await page.setContent('<section aria-label="Search Results"><li role="listitem"><div role="button"><div id="search-result-991"></div></div></li></section>');
    const expired = await callTool('open_result', { server_id: serverId, message_id: '991' });
    assert.equal(expired.isError, true);
    assert.match(expired.text, /search_server/);
  } finally {
    await page.close();
    page = original;
  }
});

async function searchableConversation() {
  await page.goto(`https://discord.com/channels/${serverId}/${channelId}`);
  await page.setContent(selectedSidebar + `<title></title>
    <div role="combobox" aria-label="Search Server" aria-controls="menu" contenteditable="true"></div>
    <div id="menu"><div role="option" onclick="document.querySelector('section').hidden=false">Search for example</div></div>
    <section aria-label="Search Results" hidden><header>1 result</header>
      <ul id="search-results" role="group"><li role="listitem"><div role="button"
        onclick="document.title+='J';document.querySelector('#message-content-2').textContent='Opened'">
        <div role="article" id="search-result-2">example</div>
      </div></li></ul>
    </section>
    <main><div role="group"><ol data-list-id="chat-messages">
      <li id="chat-messages-${channelId}-1" style="height:56px"><div id="message-content-1">Before</div><div id="message-accessories-1"></div></li>
      <li id="chat-messages-${channelId}-2"><div id="message-content-2">Original</div></li>
    </ol></div></main>`);
  const search = await callTool('search_server', { server_id: serverId, query: 'example' });
  assert.equal(search.isError, undefined, search.text);
  const open = (radius: number) => callTool('open_result', { server_id: serverId, message_id: '2', radius });
  return open;
}

test('only a complete server snapshot preserves a Jump, and reopening still checks its position', async () => {
  const open = await searchableConversation();
  await page.locator('[role=tree]').evaluate(tree => {
    tree.insertAdjacentHTML('afterbegin', `
      <button role="treeitem" aria-owns="folder-items-a" aria-expanded="true" onclick="
        this.ariaExpanded = String(this.ariaExpanded !== 'true');
        this.nextElementSibling.hidden = this.ariaExpanded === 'false';
      ">Folder</button>
      <div id="folder-items-a"><div data-dnd-name="Other">
        <div role="treeitem" data-list-item-id="guildsnav___9" aria-selected="false">Other</div>
      </div></div>`);
  });
  const list = async () => assert.equal((await callTool('list_servers')).text, JSON.stringify({
    servers: [{ id: '9', name: 'Other' }, { id: serverId, name: 'Server' }],
  }));
  assert.match((await open(0)).text, /Opened/);
  await list();
  assert.match((await open(0)).text, /Opened/);
  assert.equal(await page.title(), 'J');

  await list();
  await page.locator('main').evaluate(el => { el.style.paddingTop = '8px'; });
  assert.match((await open(0)).text, /Opened/);
  assert.equal(await page.title(), 'JJ');

  const folder = page.locator('[aria-owns="folder-items-a"]');
  await folder.click();
  assert.match((await open(0)).text, /Opened/);
  const before = await page.title();
  await list();
  assert.equal(await folder.getAttribute('aria-expanded'), 'false');
  assert.match((await open(0)).text, /Opened/);
  assert.equal(await page.title(), before + 'J');
});

test('a visible result is activated once, then wider reads reflect edits, attachments and blockers', async () => {
  const open = await searchableConversation();
  const read = () => callTool('read_channel', { server_id: serverId, channel_id: channelId });
  assert.match((await open(0)).text, /Opened/);
  assert.match((await read()).text, /Opened/);
  assert.match((await callTool('list_channels', { server_id: serverId })).text, /chat/);
  assert.match((await open(0)).text, /Opened/);
  assert.equal(await page.title(), 'J');
  for (const direction of ['newer', 'older']) {
    const boundary = await callTool('scroll_channel', { server_id: serverId, channel_id: channelId, direction });
    assert.match(boundary.text, /Opened/);
    assert.match((await open(0)).text, /Opened/);
    assert.equal(await page.title(), 'J');
  }
  await page.locator('#message-content-1').evaluate(el => { el.textContent = 'Edited'; });
  assert.match((await open(3)).text, /Edited/);
  assert.equal(await page.title(), 'J');
  await page.locator('section').evaluate(el => el.setAttribute('hidden', ''));
  assert.equal((await open(3)).isError, true);
  await page.locator('section').evaluate(el => el.removeAttribute('hidden'));
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div role="dialog">Verify</div>'));
  assert.equal((await open(10)).isError, true);
  await page.locator('[role=dialog]').evaluate(el => el.remove());
  // An inactive search invalidates reuse; a new activation is required.
  assert.match((await open(0)).text, /Opened/);
  const blue = await solid('blue', 16, 16);
  await page.route('https://media.discordapp.net/**', route => route.fulfill({ contentType: 'image/png', body: blue }));
  await page.locator('#message-accessories-1').evaluate(async el => {
    el.innerHTML = '<div class="imageWrapper_test"><img src="https://media.discordapp.net/attachments/1/2/test.png"></div>';
    await el.querySelector('img')!.decode();
  });
  const withMedia = await open(10);
  assert.deepEqual(withMedia.content.map(item => item.type), ['text', 'image']);
  assert.equal(await page.title(), 'JJ');
  const boundary = await callTool('scroll_channel', { server_id: serverId, channel_id: channelId, direction: 'older' });
  assert.deepEqual(boundary.content.map(item => item.type), ['text', 'image']);
  assert.deepEqual(JSON.parse(boundary.text).can_scroll, { older: false, newer: false });
  const interim = await read();
  assert.deepEqual(interim.content.map(item => item.type), ['text', 'image']);
  await page.locator('#message-accessories-1 img').evaluate(el => { el.setAttribute('style', 'filter: invert(1)'); });
  const changed = await open(10);
  assert.deepEqual(changed.content.map(item => item.type), ['text', 'image']);
  assert.notDeepEqual(changed.content[1], interim.content[1]);
  assert.equal(await page.title(), 'JJ');

  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div role="dialog">Verify</div>'));
  assert.equal((await read()).isError, true);
  await page.locator('[role=dialog]').evaluate(el => el.remove());
  assert.match((await open(0)).text, /Opened/);
  assert.equal(await page.title(), 'JJJ');

  // A remounted panel can reuse the button and article, but not the previous Jump.
  await page.locator('section').evaluate(el => {
    const replacement = el.cloneNode(false);
    replacement.appendChild(el.querySelector('header')!);
    replacement.appendChild(el.querySelector('ul')!);
    el.replaceWith(replacement);
  });
  assert.equal((await read()).isError, undefined);
  assert.match((await open(0)).text, /Opened/);
  assert.equal(await page.title(), 'JJJJ');

  // A channel change can restore both the old pane and the original search result.
  await page.locator('nav li').evaluate(el => {
    const link = el.querySelector('a')!;
    const other = link.cloneNode(true) as HTMLAnchorElement;
    other.setAttribute('href', link.getAttribute('href')!.replace(/\/\d+$/, '/333'));
    other.removeAttribute('aria-current');
    link.after(other);
    const original = document.querySelector('main')!;
    const next = document.createElement('main');
    next.innerHTML = '<div role="group"><ol data-list-id="chat-messages"><li id="chat-messages-333-4">Other</li></ol></div>';
    for (const target of [link, other]) target.onclick = e => {
      e.preventDefault();
      (target === link ? other : link).removeAttribute('aria-current');
      target.setAttribute('aria-current', 'page');
      document.querySelector('main')!.replaceWith(target === link ? original : next);
    };
  });
  assert.match((await callTool('read_channel', { server_id: serverId, channel_id: '333' })).text, /Other/);
  assert.match((await read()).text, /Opened/);
  assert.match((await open(0)).text, /Opened/);
  assert.equal(await page.title(), 'JJJJJ');

  // Even if the same result survives a sidebar action, this was not a snapshot.
  await page.locator('#channels').evaluate(el => el.insertAdjacentHTML('beforeend',
    `<div role="button" aria-label="More (category)" aria-expanded="false" onclick="this.ariaExpanded='true'">More</div>`));
  const expanded = await callTool('list_channels', { server_id: serverId, expand_categories: true });
  assert.equal(expanded.isError, undefined, expanded.text);
  assert.equal(await page.locator('[aria-label="More (category)"]').getAttribute('aria-expanded'), 'true');
  assert.match((await open(0)).text, /Opened/);
  assert.equal(await page.title(), 'JJJJJJ');
});
