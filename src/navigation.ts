import type { Page } from 'playwright-core';
import { enumerateServers, folder, guild, guildTree } from './folders.ts';
import type { ListChannelsArgs } from './tools.ts';

const sidebar = 'nav[aria-label$=" (server)"] #channels';
// Status labels can follow the channel type.
const readable = ':is([aria-label$=" (text channel)"], [aria-label*=" (text channel),"], [aria-label$=" (announcement channel)"], [aria-label*=" (announcement channel),"])';
const category = '[aria-expanded][aria-label$=" (category)"]';

export const channelSelectors = { guildTree, guild, sidebar, readable };
const folderHints = new WeakMap<Page, Map<string, string>>();

// Clicking folder controls in the DOM avoids scrolling the guild rail for every toggle.
async function discover(page: Page, serverId: string) {
  const tree = page.locator(guildTree);
  // The Home button and empty tree mount before the joined servers.
  await tree.locator(`${guild}, ${folder}`).first().waitFor({ state: 'attached' });
  const target = tree.locator(`${guild}[data-list-item-id="guildsnav___${serverId}"]`);
  if (await target.count()) return target;

  const closed = await tree.locator(`${folder}[aria-expanded="false"]`).evaluateAll(items =>
    items.map(item => item.getAttribute('aria-owns')));
  // A hint is speculative. Never block discovery on its old contents.
  const hint = folderHints.get(page)?.get(serverId);
  if (hint && closed.indexOf(hint) > 0) {
    const toggle = tree.locator(`${folder}[aria-owns="${hint}"]`);
    await toggle.evaluate((item: HTMLElement) => item.click());
    let found = false;
    try {
      found = !!await target.count();
      if (found) return target;
    } finally {
      if (!found) await toggle.evaluate((item: HTMLElement) => {
        if (item.getAttribute('aria-expanded') === 'true') item.click();
      });
    }
  }
  const opened = [];
  try {
    for (const group of closed) {
      const toggle = tree.locator(`${folder}[aria-owns="${group}"]`);
      await toggle.evaluate((item: HTMLElement) => item.click());
      opened.push(toggle);
      await tree.locator(`[id="${group}"] ${guild}`).first().waitFor({ state: 'attached' });
      if (await target.count()) {
        opened.pop(); // Leave only the requested server's folder open.
        return target;
      }
    }
    throw new Error(`Server ${serverId} is not in the joined server list.`);
  } finally {
    for (const toggle of opened) {
      await toggle.evaluate((item: HTMLElement) => {
        if (item.getAttribute('aria-expanded') === 'true') item.click();
      });
    }
  }
}

export async function listServers(page: Page) {
  const servers = await enumerateServers(page);
  const hints = new Map<string, string>();
  folderHints.set(page, hints);
  return servers.map(({ id, name, group }) => {
    if (group) hints.set(id, group);
    return { id, name };
  });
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
    signal.throwIfAborted();
    const { next, count, pending, changed } = await toggles.evaluateAll((items: HTMLElement[]) => {
      let changed = false;
      let next = 0;
      for (; next < items.length; next++) {
        const item = items[next];
        if (!item.isConnected) break;
        if (item.ariaExpanded !== 'false') continue;
        // DOM clicks bypass Playwright's dialog handler and pointer checks.
        if (document.querySelector('[role="dialog"],[role="alertdialog"],dialog[open]') ||
            item.closest(':disabled,[aria-disabled="true"],[inert]')) break;
        const { x, y, width, height } = item.getBoundingClientRect();
        if (!item.contains(document.elementFromPoint(x + width / 2, y + height / 2))) break;
        item.click();
        changed = true;
        // Never click a second time if the update is deferred or replaces the sidebar.
        if (!item.isConnected || item.getAttribute('aria-expanded') !== 'true') {
          return { next: next + 1, count: items.length, pending: true, changed };
        }
      }
      return { next, count: items.length, pending: false, changed };
    });
    signal.throwIfAborted();
    const expanded = page.locator('[aria-expanded="true"]');
    if (pending) await toggles.nth(next - 1).and(expanded).waitFor();
    // Re-resolve remaining controls after a re-render, or use Playwright's
    // actionability checks for a dialog, disabled control or offscreen target.
    for (let i = next; i < count; i++) {
      signal.throwIfAborted();
      const toggle = toggles.nth(i);
      if (await toggle.getAttribute('aria-expanded') === 'false') {
        signal.throwIfAborted();
        await toggle.click();
        signal.throwIfAborted();
        await toggle.and(expanded).waitFor();
      }
    }
    signal.throwIfAborted();
    // Expansion can precede the channel mount. Allow a full render cycle
    // after the last activation, once per batch, including empty categories.
    if (changed || next < count) {
      const ready = await page.waitForFunction(() => {
        const { promise, resolve } = Promise.withResolvers<boolean>();
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
        return promise;
      });
      await ready.dispose();
      signal.throwIfAborted();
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
