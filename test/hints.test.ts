import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { listChannels, listServers } from '../src/navigation.ts';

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

test('a listed server opens only its folder; a moved server is selected by live ID, not name', async t => {
  const browser = await chromium.launch(process.env.DISCORD_MCP_BROWSER_PATH
    ? { executablePath: process.env.DISCORD_MCP_BROWSER_PATH }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const signal = new AbortController().signal;
  await page.setContent(rail('1', '2'));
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
