import type { Page } from 'playwright-core';
import { discover, enumerateServers, expandedServers, guild, guildTree, type RailServer } from './folders.ts';
import type { ListChannelsArgs } from './tools.ts';

const sidebar = 'nav[aria-label$=" (server)"] #channels';
// Status labels can follow the channel type.
const readable = ':is([aria-label$=" (text channel)"], [aria-label*=" (text channel),"], [aria-label$=" (announcement channel)"], [aria-label*=" (announcement channel),"])';
const category = '[aria-expanded][aria-label$=" (category)"]';

export const channelSelectors = { guildTree, guild, sidebar, readable, category };
const folderHints = new WeakMap<Page, Map<string, string>>();

function rememberFolders(page: Page, servers: RailServer[]) {
  const hints = new Map<string, string>();
  folderHints.set(page, hints);
  return servers.map(({ id, name, group }) => {
    if (group) hints.set(id, group);
    return { id, name };
  });
}

export async function listServers(page: Page) {
  return rememberFolders(page, await enumerateServers(page));
}

export async function readServerSnapshot(page: Page) {
  const servers = await expandedServers(page);
  return servers ? JSON.stringify({ servers: rememberFolders(page, servers) }) : null;
}

export async function selectServer(page: Page, serverId: string, signal: AbortSignal) {
  await discover(page, serverId, signal, folderHints.get(page)?.get(serverId), async item => {
    if (await item.getAttribute('aria-selected', { signal }) !== 'true') await item.click({ signal });
    await page.locator(`${sidebar} a[href^="/channels/${serverId}/"]:visible`).first().waitFor({ signal });
  });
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
    if (pending) await toggles.nth(next - 1).and(expanded).waitFor({ signal });
    // Re-resolve remaining controls after a re-render, or use Playwright's
    // actionability checks for a dialog, disabled control or offscreen target.
    for (let i = next; i < count; i++) {
      signal.throwIfAborted();
      const toggle = toggles.nth(i);
      if (await toggle.getAttribute('aria-expanded', { signal }) === 'false') {
        await toggle.click({ signal });
        await toggle.and(expanded).waitFor({ signal });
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
      }, undefined, { signal });
      await ready.dispose();
      signal.throwIfAborted();
    }
  }
  const links = `a[href^="/channels/${serverId}/"]`;
  return nav.locator(`${category}:visible, ${links}:visible`).evaluateAll(readSidebar, { serverId, readable });
}

// Runs in the page for both a fresh navigation and an already selected server.
export function readSidebar(items: HTMLElement[], { serverId, readable }: { serverId: string; readable: string }) {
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
}

export async function selectChannel(page: Page, serverId: string, channelId: string, signal: AbortSignal) {
  await selectServer(page, serverId, signal);
  const selector = `${sidebar} a[href="/channels/${serverId}/${channelId}"]${readable}`;
  const link = page.locator(selector);
  if (!await link.isVisible()) {
    throw new Error(`No visible text or announcement channel ${channelId} in server ${serverId}. Check collapsed categories.`);
  }
  signal.throwIfAborted();
  if (await link.getAttribute('aria-current', { signal }) !== 'page') await link.click({ signal });
  await page.locator(`${selector}[aria-current="page"]`).waitFor({ signal });
}
