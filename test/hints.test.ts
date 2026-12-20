import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import { listChannels, listServers, readServerSnapshot } from '../src/navigation.ts';

let browser: Browser;

before(async () => {
  browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
});

after(async () => { await browser?.close(); });

async function sidebar(t: TestContext) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(2000);
  await page.setContent(rail('1', '2'));
  return page;
}

function rail(first: string, last: string) {
  return `<div role="tree" data-list-id="guildsnav">
    ${[first, last].map((id, i) => `
      <button role="treeitem" aria-expanded="false" aria-owns="folder-items-${i}" onclick="
        const group = this.nextElementSibling;
        this.ariaExpanded = String(!group.childElementCount);
        group.replaceChildren(...(group.childElementCount ? [] : [group.nextElementSibling.content.cloneNode(true)]));
      ">Folder ${i}</button>
      <div id="folder-items-${i}"></div>
      <template><div data-dnd-name="Same name"><div role="treeitem" data-list-item-id="guildsnav___${id}"
        aria-selected="false" onclick="document.querySelector('#channels').innerHTML = '&lt;a href=/channels/${id}/10&gt;general&lt;/a&gt;'">${id}</div></div></template>`).join('')}
    </div><nav aria-label="Test (server)"><div id="channels"></div></nav>`;
}

const signal = new AbortController().signal;

const home = `<div role="tree" data-list-id="guildsnav"><div data-dnd-name="Home">
  <div role="treeitem" data-list-item-id="guildsnav___home" aria-selected="true">Home</div>
</div></div>`;

test('a listed server opens only its folder; a moved server is selected by live ID, not name', async t => {
  const page = await sidebar(t);
  assert.deepEqual(await listServers(page), [{ id: '1', name: 'Same name' }, { id: '2', name: 'Same name' }]);
  await page.locator('button').first().evaluate(button => button.addEventListener('click', () => button.textContent = 'Touched'));
  await listChannels(page, { server_id: '2' }, signal);
  assert.equal(await page.locator('button').first().textContent(), 'Folder 0');

  await page.setContent(rail('2', '1'));
  await listChannels(page, { server_id: '2' }, signal);
  assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/2/10');
  assert.equal(await page.locator('[aria-expanded="true"]').getAttribute('aria-owns'), 'folder-items-0');

  // The old folder is still listed, but its contents no longer mount.
  await page.setContent(rail('2', '1'));
  await page.locator('button').last().evaluate(button => {
    button.onclick = () => { button.ariaExpanded = String(button.ariaExpanded !== 'true'); };
  });
  await listChannels(page, { server_id: '2' }, signal);
  assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/2/10');
  assert.equal(await page.locator('[aria-expanded="true"]').getAttribute('aria-owns'), 'folder-items-0');
});

test('a fully mounted snapshot keeps rail order and hints when the folders later close', async t => {
  const page = await sidebar(t);
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: rail('9', '2') }));
  await page.goto('https://discord.com/channels/@me');
  const toggleBoth = () => page.evaluate(() => document.querySelectorAll('button').forEach(button => button.click()));
  await toggleBoth();
  const snapshot = await readServerSnapshot(page);
  assert.equal(snapshot, JSON.stringify({ servers: [{ id: '9', name: 'Same name' }, { id: '2', name: 'Same name' }] }));
  await toggleBoth();
  assert.equal(await readServerSnapshot(page), null);
  await page.locator('button').first().evaluate(button => button.addEventListener('click', () => button.textContent = 'Touched'));
  await listChannels(page, { server_id: '2' }, signal);
  assert.equal(await page.locator('button').first().textContent(), 'Folder 0');
  assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/2/10');
});

test('a Home-only rail or an expanded folder missing its guilds cannot provide a snapshot', async t => {
  const page = await sidebar(t);
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: home }));
  await page.goto('https://discord.com/channels/@me');
  assert.equal(await readServerSnapshot(page), null);
  page.setDefaultTimeout(300);
  assert.deepEqual(await listServers(page), []);
  await assert.rejects(listChannels(page, { server_id: '3' }, signal), /Server 3 is not in the joined server list/);
  page.setDefaultTimeout(2000);
  await page.setContent(rail('1', '2'));
  await page.evaluate(() => {
    const [first, last] = document.querySelectorAll('button');
    first.click();
    last.ariaExpanded = 'true';
  });
  assert.equal(await readServerSnapshot(page), null);
  const pending = listServers(page);
  await page.locator('button').last().click();
  assert.deepEqual(await pending, [{ id: '1', name: 'Same name' }, { id: '2', name: 'Same name' }]);
});

for (const operation of ['listing', 'lookup']) {
  test(`${operation} waits for guilds after Home appears first`, async t => {
    const page = await sidebar(t);
    await page.setContent(home + '<nav aria-label="Late (server)"><div id="channels"></div></nav>');
    const pending = operation === 'listing' ? listServers(page) : listChannels(page, { server_id: '3' }, signal);
    await page.evaluate(() => {
      const tree = document.querySelector('[role="tree"]')!;
      const mount = () => tree.insertAdjacentHTML('beforeend', `<div data-dnd-name="Late">
        <div role="treeitem" data-list-item-id="guildsnav___3" aria-selected="false"
          onclick="document.querySelector('#channels').innerHTML = '&lt;a href=/channels/3/10&gt;general&lt;/a&gt;'">Late</div></div>`);
      let frames = 0;
      requestAnimationFrame(function loading() {
        if (++frames < 6) requestAnimationFrame(loading);
        else mount();
      });
    });
    const result = await pending;
    if (operation === 'listing') {
      assert.deepEqual(result, [{ id: '3', name: 'Late' }]);
    } else {
      assert.ok(!Array.isArray(result));
      assert.deepEqual(result.channels.map(channel => channel.id), ['10']);
    }
  });
}

test('aborting the server click restores the newly opened folder but preserves an existing one', async t => {
  const page = await sidebar(t);
  await page.locator('button').first().click();
  await page.locator('[role=tree]').evaluate(tree => {
    tree.addEventListener('pointerover', event => {
      if ((event.target as Element).matches('[aria-selected]')) {
        tree.insertAdjacentHTML('afterend', '<div id="cover" style="position:fixed;inset:0"></div>');
      }
    });
  });
  const controller = new AbortController();
  const pending = listChannels(page, { server_id: '2' }, controller.signal);
  const cover = page.locator('#cover');
  await cover.waitFor();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await cover.evaluate(node => node.remove());
  assert.equal(await page.locator('[aria-expanded="true"]').getAttribute('aria-owns'), 'folder-items-0');
  assert.equal(await page.locator('#channels a').count(), 0);
});

test('a busy Home-only rail cannot prove an empty list or a missing server', async t => {
  const page = await sidebar(t);
  await page.setContent(home);
  page.setDefaultTimeout(300);
  await page.locator('[role=tree]').evaluate(tree => { tree.ariaBusy = 'true'; });
  await assert.rejects(listServers(page), { name: 'TimeoutError' });
  await assert.rejects(listChannels(page, { server_id: '3' }, signal), { name: 'TimeoutError' });
});

test('an unhinted hit in the first microtask leaves later folders untouched', async t => {
  const page = await sidebar(t);
  await page.locator('button').first().evaluate(button => {
    const toggle = button.onclick!;
    button.onclick = event => queueMicrotask(() => toggle.call(button, event));
  });
  await page.locator('button').last().evaluate(button => button.addEventListener('click', () => button.textContent = 'Touched'));
  await listChannels(page, { server_id: '1' }, signal);
  assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/1/10');
  assert.equal(await page.locator('button').last().textContent(), 'Folder 1');
});

test('deferred folders open together; the hit can arrive before an unrelated folder loads', async t => {
  const page = await sidebar(t);
  await page.evaluate(() => {
    const [first, last] = document.querySelectorAll('button');
    const toggle = first.onclick!;
    first.onclick = event => {
      first.ariaExpanded = 'true';
      // The rail commits its deferred updates together after the second click.
      last.onclick = () => {
        last.onclick = () => { last.ariaExpanded = 'false'; };
        requestAnimationFrame(() => {
          toggle.call(first, event);
          requestAnimationFrame(() => { last.ariaExpanded = 'true'; });
        });
      };
    };
  });
  await listChannels(page, { server_id: '1' }, signal);
  assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/1/10');
  assert.equal(await page.locator('[aria-expanded="true"]').getAttribute('aria-owns'), 'folder-items-0');
});

test('a stale hint survives a rail remount without toggling its pending expansion twice', async t => {
  const page = await sidebar(t);
  await listServers(page);
  await page.setContent(rail('2', '1'));
  await page.locator('button').last().evaluate(button => {
    const tree = button.parentElement!;
    const toggle = button.onclick!;
    button.onclick = event => {
      const children = [...tree.children];
      tree.replaceChildren();
      requestAnimationFrame(() => {
        tree.replaceChildren(...children);
        toggle.call(button, event);
      });
    };
  });
  await listChannels(page, { server_id: '2' }, signal);
  assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/2/10');
  assert.equal(await page.locator('[aria-expanded="true"]').getAttribute('aria-owns'), 'folder-items-0');
});

test('a real miss restores only the folders discovery opened', async t => {
  const page = await sidebar(t);
  await page.locator('button').first().click();
  await assert.rejects(listChannels(page, { server_id: '3' }, signal), /Server 3 is not in the joined server list/);
  assert.equal(await page.locator('[aria-expanded="true"]').getAttribute('aria-owns'), 'folder-items-0');
  assert.equal(await page.locator('#channels a').count(), 0);
});

test('cancelling while folder contents are pending restores the rail without selecting a server', async t => {
  const page = await sidebar(t);
  const controller = new AbortController();
  await page.locator('button').first().evaluate(button => {
    button.onclick = () => { button.ariaExpanded = String(button.ariaExpanded !== 'true'); };
  });
  const pending = listChannels(page, { server_id: '3' }, controller.signal);
  await page.locator('[aria-expanded="true"]').first().waitFor();
  controller.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal(await page.locator('[aria-expanded="true"]').count(), 0);
  assert.equal(await page.locator('#channels a').count(), 0);
});

test('a dialog appearing during expansion blocks further DOM clicks until it closes', async t => {
  const page = await sidebar(t);
  await page.evaluate(() => {
    const [first, last] = document.querySelectorAll('button');
    first.addEventListener('click', () => {
      const dialog = document.body.appendChild(document.createElement('dialog'));
      dialog.show();
      requestAnimationFrame(() => requestAnimationFrame(() => dialog.remove()));
    }, { once: true });
    last.addEventListener('click', () => {
      if (document.querySelector('dialog[open]')) last.textContent = 'Clicked through dialog';
    });
  });
  await listChannels(page, { server_id: '2' }, signal);
  assert.equal(await page.locator('button').last().textContent(), 'Folder 1');
  assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/2/10');
});

test('an empty dialog container does not prevent folder discovery', async t => {
  const page = await sidebar(t);
  await page.evaluate(() => document.body.appendChild(document.createElement('div')).setAttribute('role', 'dialog'));
  await listChannels(page, { server_id: '1' }, AbortSignal.timeout(1600));
  assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/1/10');
});

test('a folder mounted during expansion participates in listing and lookup and is restored on a miss', async t => {
  const page = await sidebar(t);
  for (const id of [null, '3', '4']) {
    await page.setContent(rail('1', '2'));
    await page.locator('button').first().evaluate(button => {
      button.addEventListener('click', () => {
        const tree = button.parentElement!;
        const next = tree.querySelector('button:last-of-type')!;
        const html = [next, next.nextElementSibling!, next.nextElementSibling!.nextElementSibling!]
          .map(item => item.outerHTML).join('').replaceAll('folder-items-1', 'folder-items-2')
          .replaceAll('guildsnav___2', 'guildsnav___3').replaceAll('/channels/2/', '/channels/3/');
        tree.insertAdjacentHTML('beforeend', html);
      }, { once: true });
    });
    if (id === null) {
      assert.deepEqual((await listServers(page)).map(server => server.id), ['1', '2', '3']);
      assert.equal(await page.locator('[aria-expanded=true]').count(), 0);
      continue;
    }
    const lookup = listChannels(page, { server_id: id }, signal);
    if (id === '3') {
      await lookup;
      assert.equal(await page.locator('#channels a').getAttribute('href'), '/channels/3/10');
      assert.equal(await page.locator('[aria-expanded=true]').getAttribute('aria-owns'), 'folder-items-2');
    } else {
      await assert.rejects(lookup, /Server 4 is not in the joined server list/);
      assert.equal(await page.locator('[aria-expanded=true]').count(), 0);
    }
  }
});
