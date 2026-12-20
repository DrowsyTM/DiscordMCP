import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { discover, enumerateServers } from '../src/folders.ts';

let browser: Browser;
let page: Page;

before(async () => {
  browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  page = await browser.newPage();
  page.setDefaultTimeout(1800);
});

after(async () => { await browser?.close(); });

async function rail(blocked = '') {
  await page.setContent('<div role="tree" data-list-id="guildsnav"></div>');
  await page.evaluate(blocked => {
    const open = new Set(['2']);
    const loaded = new Set(open);
    const server = (id: string) => `<div data-dnd-name="Server ${id}"><div role="treeitem"
      data-list-item-id="guildsnav___${id}" aria-selected="false"></div></div>`;
    function render() {
      document.querySelector('[role="tree"]')!.innerHTML = server('0') + ['1', '2', '3'].map(id =>
        `<div role="treeitem" aria-owns="folder-items-${id}" aria-expanded="${open.has(id)}"></div>` +
        (loaded.has(id) ? `<div id="folder-items-${id}">${server(id)}</div>` : '')).join('');
    }
    document.querySelector('[role="tree"]')!.addEventListener('click', event => {
      const id = (event.target as Element).getAttribute('aria-owns')!.slice('folder-items-'.length);
      if (open.delete(id)) loaded.delete(id);
      else {
        open.add(id);
        if (id !== blocked) queueMicrotask(() => {
          if (open.has(id)) loaded.add(id);
          render();
        });
      }
      render(); // Replace even the other controls on every click.
    });
    render();
  }, blocked);
}

async function assertRestored() {
  assert.deepEqual(await page.locator('[aria-expanded]').evaluateAll(items =>
    items.map(item => item.getAttribute('aria-expanded'))), ['false', 'true', 'false']);
}

test('server discovery follows rail order across re-renders and preserves open folders', async () => {
  await rail();
  assert.deepEqual(await enumerateServers(page), [
    { id: '0', name: 'Server 0' },
    ...['1', '2', '3'].map(id => ({ id, name: `Server ${id}`, group: `folder-items-${id}` })),
  ]);
  await assertRestored();
});

test('a folder that never mounts its servers still gets closed on timeout', async () => {
  await rail('3');
  await assert.rejects(enumerateServers(page), { name: 'TimeoutError' });
  await assertRestored();
});

test('an unready folder cannot prove a missing server, and discovery cleans up on timeout', async () => {
  await rail('1');
  await assert.rejects(discover(page, '4', new AbortController().signal), { name: 'TimeoutError' });
  await assertRestored();
});

test('a busy folder cannot prove a miss even after its first guild mounts', async () => {
  await page.setContent(`<div role="tree" data-list-id="guildsnav">
    <button role="treeitem" aria-expanded="false" aria-owns="folder-items-2">Folder</button>
    <div id="folder-items-2"></div>
  </div>`);
  await page.locator('button').evaluate(button => {
    const group = button.nextElementSibling!;
    button.onclick = () => {
      button.ariaExpanded = 'true';
      group.ariaBusy = 'true';
      group.innerHTML = `<div data-dnd-name="First"><div role="treeitem"
        data-list-item-id="guildsnav___2" aria-selected="false">First</div></div>`;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        group.insertAdjacentHTML('beforeend', `<div data-dnd-name="Late"><div role="treeitem"
          data-list-item-id="guildsnav___4" aria-selected="false">Late</div></div>`);
        group.ariaBusy = 'false';
      }));
    };
  });
  const target = await discover(page, '4', new AbortController().signal);
  assert.equal(await target.innerText(), 'Late');
  assert.equal(await page.locator('button').getAttribute('aria-expanded'), 'true');
});

test('replacing all controls on each click still leaves just the original and target folders open', async () => {
  await rail();
  const target = await discover(page, '3', new AbortController().signal);
  assert.equal(await target.getAttribute('data-list-item-id'), 'guildsnav___3');
  assert.deepEqual(await page.locator('[aria-expanded]').evaluateAll(items =>
    items.map(item => item.ariaExpanded)), ['false', 'true', 'true']);
});
