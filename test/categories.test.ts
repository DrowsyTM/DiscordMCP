import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { withDialogs } from '../src/dialogs.ts';
import { listChannels, selectChannel } from '../src/navigation.ts';

let browser: Browser;
let page: Page;
const expand = { server_id: '1', expand_categories: true };
const signal = new AbortController().signal;

before(async () => {
  browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  page = await browser.newPage();
  page.setDefaultTimeout(1500);
});
after(() => browser?.close());

function sidebar(onClick = '') {
  return `<div role="tree" data-list-id="guildsnav">
    <div data-dnd-name="Test"><div role="treeitem" data-list-item-id="guildsnav___1" aria-selected="true">Test</div></div>
  </div><nav aria-label="Test (server)"><div id="channels">
    <a href="/channels/1/1">home</a>
    <button hidden aria-label="Hidden (category)" aria-expanded="false">Hidden</button>
    ${['First', 'Open', 'Last'].map((name, i) => `
      <button aria-label="${name} (category)" aria-expanded="${i === 1}">${name}</button>
      <a href="/channels/1/${i + 2}" ${i === 1 ? '' : 'hidden'}>${name}</a>`).join('')}
  </div></nav><script>
    document.querySelector('nav').onclick = ({target}) => {
      const mount = () => {
        target.ariaExpanded = 'true';
        target.nextElementSibling.hidden = false;
        const sidebar = document.getElementById('channels');
        sidebar.replaceWith(sidebar.cloneNode(true));
      };
      ${onClick || 'mount()'}
    };
  </script>`;
}

test('only explicit expansion opens visible categories across sidebar replacements', async () => {
  await page.setContent(sidebar());
  const initial = await listChannels(page, { server_id: '1' }, signal);
  assert.deepEqual(initial.collapsed_categories, ['First', 'Last']);
  assert.deepEqual(initial.channels.map(c => c.id), ['1', '3']);
  assert.deepEqual(await listChannels(page, { ...expand, expand_categories: false }, signal), initial);
  const result = await listChannels(page, expand, signal);
  assert.deepEqual(result.collapsed_categories, []);
  assert.deepEqual(result.channels.map(c => [c.id, c.category]), [['1', undefined], ['2', 'First'], ['3', 'Open'], ['4', 'Last']]);
  assert.equal(await page.locator('button[hidden]').getAttribute('aria-expanded'), 'false');
});

test('waits for deferred expansion before collecting channel links', async () => {
  await page.setContent(sidebar('requestAnimationFrame(() => requestAnimationFrame(mount))'));
  assert.deepEqual((await listChannels(page, expand, signal)).channels.map(c => c.id), ['1', '2', '3', '4']);
});

for (const frames of [1, 2]) {
  test(`channels mount ${frames} frame(s) after aria-expanded changes`, async () => {
    await page.setContent(sidebar(`
      target.ariaExpanded = 'true';
      const mountLink = () => { target.nextElementSibling.hidden = false; };
      requestAnimationFrame(${frames === 1 ? 'mountLink' : '() => requestAnimationFrame(mountLink)'});
    `));
    assert.deepEqual((await listChannels(page, expand, signal)).channels.map(c => c.id), ['1', '2', '3', '4']);
  });
}

test('cancellation during expansion leaves later categories closed', async () => {
  const controller = new AbortController();
  await page.exposeFunction('cancelListing', () => controller.abort());
  await page.setContent(sidebar('cancelListing().then(mount)'));
  await assert.rejects(listChannels(page, expand, controller.signal), { name: 'AbortError' });
  assert.equal(await page.locator('button').last().getAttribute('aria-expanded'), 'false');
});

for (const step of ['server', 'channel', 'category'] as const) {
  test(`aborting an intercepted ${step} click prevents late activation`, async () => {
    await page.mouse.move(700, 500);
    await page.setContent(sidebar());
    await page.evaluate(step => {
      const server = document.querySelector<HTMLElement>('[aria-selected]')!;
      const channel = document.querySelector<HTMLAnchorElement>('nav a')!;
      const category = document.querySelector<HTMLElement>('[aria-label="Last (category)"]')!;
      server.ariaSelected = String(step !== 'server');
      channel.ariaLabel = 'general (text channel)';
      document.querySelector('nav')!.onclick = null;
      document.querySelector('[aria-label="First (category)"]')!.ariaExpanded = 'true';
      // An offscreen category needs Playwright's scroll and actionability checks.
      if (step === 'category') category.style.cssText = 'display:block;margin-top:120vh';
      const item = { server, channel, category }[step];
      item.addEventListener('pointerover', () => {
        const overlay = document.body.appendChild(document.createElement('div'));
        overlay.id = 'overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:white';
      }, { once: true });
      item.onclick = event => {
        event.preventDefault();
        document.title += 'clicked';
        if (step === 'server') server.ariaSelected = 'true';
        if (step === 'channel') channel.ariaCurrent = 'page';
        if (step === 'category') category.ariaExpanded = 'true';
      };
    }, step);
    const navigate = (signal: AbortSignal) => step === 'channel'
      ? selectChannel(page, '1', '1', signal)
      : listChannels(page, { server_id: '1', expand_categories: step === 'category' }, signal);
    const controller = new AbortController();
    const pending = navigate(controller.signal);
    const overlay = page.locator('#overlay');
    await overlay.waitFor();
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await overlay.evaluate(node => node.remove());
    assert.equal(await page.title(), '');
    await navigate(signal);
    assert.equal(await page.title(), 'clicked');
  });
}

test('aborting after the first category click cancels the wait for deferred expansion', async () => {
  await page.setContent(sidebar('target.textContent = "Opening"'));
  const controller = new AbortController();
  const pending = listChannels(page, expand, controller.signal);
  await page.getByText('Opening').waitFor();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await page.locator('button').last().innerText(), 'Last');
});

test('a blocking dialog appearing during expansion stops subsequent clicks', async () => {
  await page.setContent(sidebar(`
    target.ariaExpanded = 'true';
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><h2>Verify account</h2></div>');
  `));
  await assert.rejects(withDialogs(page, () => listChannels(page, expand, signal)), /Verify account/);
  assert.equal(await page.locator('button').last().getAttribute('aria-expanded'), 'false');
});

test('never clicks through an overlay without dialog semantics', async () => {
  await page.setContent(sidebar() + '<div style="position:fixed;inset:0;background:white"></div>');
  await assert.rejects(listChannels(page, expand, signal), { name: 'TimeoutError' });
  assert.equal(await page.locator('button:visible').first().getAttribute('aria-expanded'), 'false');
});
