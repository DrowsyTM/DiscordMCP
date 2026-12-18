import type { Locator, Page } from 'playwright-core';
import type { ListChannelsArgs } from './tools.ts';

const guildTree = '[role="tree"][data-list-id="guildsnav"]';
const guild = '[data-dnd-name] > div[role="treeitem"][data-list-item-id^="guildsnav___"][aria-selected]:not([aria-expanded])';
const folder = '[role="treeitem"][aria-owns^="folder-items-"][aria-expanded]';
const sidebar = 'nav[aria-label$=" (server)"] #channels';
// Status labels can follow the channel type.
const readable = ':is([aria-label$=" (text channel)"], [aria-label*=" (text channel),"], [aria-label$=" (announcement channel)"], [aria-label*=" (announcement channel),"])';
const category = '[aria-expanded][aria-label$=" (category)"]';

// Clicking folder controls in the DOM avoids scrolling the guild rail for every toggle.
function discover(page: Page): Promise<{ id: string; name: string }[]>;
function discover(page: Page, serverId: string): Promise<Locator>;
async function discover(page: Page, serverId?: string) {
  const tree = page.locator(guildTree);
  // The Home button and empty tree mount before the joined servers.
  await tree.locator(`${guild}, ${folder}`).first().waitFor({ state: 'attached' });
  const target = serverId === undefined ? undefined : tree.locator(`${guild}[data-list-item-id="guildsnav___${serverId}"]`);
  if (target && await target.count()) return target;

  const closed = await tree.locator(`${folder}[aria-expanded="false"]`).evaluateAll(items =>
    items.map(item => item.getAttribute('aria-owns')));
  const opened = [];
  try {
    for (const group of closed) {
      const toggle = tree.locator(`${folder}[aria-owns="${group}"]`);
      await toggle.evaluate((item: HTMLElement) => item.click());
      opened.push(toggle);
      await tree.locator(`[id="${group}"] ${guild}`).first().waitFor({ state: 'attached' });
      if (target && await target.count()) {
        opened.pop(); // Leave only the requested server's folder open.
        return target;
      }
    }
    if (target) throw new Error(`Server ${serverId} is not in the joined server list.`);

    return await tree.locator(guild).evaluateAll(items => {
      const servers = [];
      for (const item of items) {
        const id = /^guildsnav___(\d+)$/.exec(item.dataset.listItemId!)?.[1];
        if (!id) continue;
        const name = item.parentElement?.dataset.dndName;
        if (!name) throw new Error(`Missing sidebar name for server ${id}.`);
        servers.push({ id, name });
      }
      return servers;
    });
  } finally {
    for (const toggle of opened) {
      await toggle.evaluate((item: HTMLElement) => {
        if (item.getAttribute('aria-expanded') === 'true') item.click();
      });
    }
  }
}

export async function listServers(page: Page) {
  return discover(page);
}

export async function selectServer(page: Page, serverId: string, signal: AbortSignal) {
  const item = await discover(page, serverId);
  signal.throwIfAborted();
  if (await item.getAttribute('aria-selected') !== 'true') await item.click();
  await page.locator(`${sidebar} a[href^="/channels/${serverId}/"]:visible`).first().waitFor();
}

export async function listChannels(page: Page, { server_id: serverId, expand_categories }: ListChannelsArgs, signal: AbortSignal) {
  await selectServer(page, serverId, signal);
  const nav = page.locator(sidebar);
  if (expand_categories) {
    const toggles = nav.locator(`${category}:visible`);
    const count = await toggles.count();
    for (let i = 0; i < count; i++) {
      const toggle = toggles.nth(i);
      if (await toggle.getAttribute('aria-expanded') === 'false') {
        signal.throwIfAborted();
        await toggle.click();
        await toggle.and(page.locator('[aria-expanded="true"]')).waitFor();
      }
    }
  }
  const links = `a[href^="/channels/${serverId}/"]`;
  return nav.locator(`${category}:visible, ${links}:visible`).evaluateAll((items: HTMLElement[], { serverId, readable }) => {
    const channels = [];
    const collapsed_categories = [];
    let category;
    for (const item of items) {
      const label = item.getAttribute('aria-label');
      if (item.hasAttribute('aria-expanded') && label?.endsWith(' (category)')) {
        category = label.slice(0, -' (category)'.length);
        if (item.getAttribute('aria-expanded') === 'false') collapsed_categories.push(category);
        continue;
      }
      const href = item.getAttribute('href');
      const id = href && /^\/channels\/\d+\/(\d+)$/.exec(href)?.[1];
      if (!id) continue;
      const name = item.closest<HTMLLIElement>('li[data-dnd-name]')?.dataset.dndName ?? item.innerText.split('\n').at(-1);
      if (!name) throw new Error(`Missing sidebar name for channel ${id}.`);
      channels.push({ id, name, label, readable: item.matches(readable), ...(category && { category }) });
    }
    return { server_id: serverId, channels, collapsed_categories };
  }, { serverId, readable });
}

export async function selectChannel(page: Page, serverId: string, channelId: string, signal: AbortSignal) {
  await selectServer(page, serverId, signal);
  const selector = `${sidebar} a[href="/channels/${serverId}/${channelId}"]${readable}`;
  const link = page.locator(selector);
  if (!await link.isVisible()) {
    throw new Error(`No visible text or announcement channel ${channelId} in server ${serverId}. Check collapsed categories.`);
  }
  signal.throwIfAborted();
  if (await link.getAttribute('aria-current') !== 'page') await link.click();
  await page.locator(`${selector}[aria-current="page"]`).waitFor();
}
