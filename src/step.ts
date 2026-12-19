import type { Page } from 'playwright-core';
import { checkDialogs } from './dialogs.ts';
import { timeline } from './messages.ts';
import { channelSelectors } from './navigation.ts';
import { readCurrentView } from './snapshot.ts';
import type { ScrollArgs } from './tools.ts';

// Only null permits wheel input. A dispatched step must settle or fail,
// never issue a second scroll.
export async function stepNewer(page: Page, args: ScrollArgs, signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted();
  if (args.direction !== 'newer') return null;
  const { server_id, channel_id } = args;
  const settled = await page.evaluate(async ({ guildTree, guild, sidebar, readable, timeline, server_id, channel_id }) => {
    const prefix = `/channels/${server_id}/`;
    const path = `${prefix}${channel_id}`;
    if (location.origin !== 'https://discord.com' || !new RegExp(`^${path}(/\\d+)?/?$`).test(location.pathname) ||
        document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open], form input[type="password"]')) return null;
    // Like the snapshot, leave shadow-root dialog checks to Playwright.
    const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) if ((walker.currentNode as Element).shadowRoot) return null;

    const servers = document.querySelectorAll(`${guildTree} ${guild}[aria-selected="true"]`);
    const panels = document.querySelectorAll(sidebar);
    if (servers.length !== 1 || servers[0].getAttribute('data-list-item-id') !== `guildsnav___${server_id}` ||
        panels.length !== 1 || panels[0].querySelector(`a[href^="/channels/"]:not([href^="${prefix}"])`)) return null;
    const links = panels[0].querySelectorAll(`a[href="${path}"]${readable}`);
    const lists = document.querySelectorAll(timeline);
    const visible = { visibilityProperty: true, opacityProperty: true };
    if (links.length !== 1 || !links[0].checkVisibility(visible) || lists.length !== 1 ||
        panels[0].querySelectorAll('a[aria-current="page"]').length !== 1 ||
        document.querySelector(`nav a[aria-current="page"][href^="${prefix}"]`) !== links[0]) return null;
    const list = lists[0];
    const pane = list.closest('[role="group"]');
    const row = `li[id^="chat-messages-${channel_id}-"]`;
    if (!pane?.checkVisibility(visible) || !list.querySelector(row) ||
        list.querySelector(`li[id^="chat-messages-"]:not(${row})`) || !['auto', 'scroll'].includes(getComputedStyle(pane).overflowY)) return null;
    const { x, y, width, height } = pane.getBoundingClientRect();
    const top = pane.scrollTop;
    const max = pane.scrollHeight - pane.clientHeight;
    if (top >= max - 1 || !pane.contains(document.elementFromPoint(x + width / 2, y + height / 2))) return null;

    const step = Math.round(height * 0.8);
    pane.scrollBy({ top: step, behavior: 'instant' });
    // A scroll listener can revert the step or mount the next rows over
    // several paints. Wait for two quiet frames, never send another input.
    let quiet = 0;
    let position = pane.scrollTop;
    let size = pane.scrollHeight;
    const changes = new MutationObserver(() => { quiet = 0; });
    changes.observe(pane, { subtree: true, childList: true, characterData: true });
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const observe = () => {
      if (!pane.isConnected) return resolve(false);
      if (position !== pane.scrollTop || size !== pane.scrollHeight) {
        quiet = 0;
        position = pane.scrollTop;
        size = pane.scrollHeight;
      }
      if (position > top && ++quiet >= 2) return resolve(true);
      frame = requestAnimationFrame(observe);
    };
    let frame = requestAnimationFrame(observe);
    const timer = setTimeout(() => resolve(false), 800);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      changes.disconnect();
    }
  }, { ...channelSelectors, timeline, server_id, channel_id });
  signal.throwIfAborted();
  if (settled === null) return null;
  if (settled) {
    // Recheck selection, blockers and media eligibility against the new rows.
    const result = await readCurrentView(page, { server_id, channel_id });
    signal.throwIfAborted();
    if (result !== null) return result;
  }
  await checkDialogs(page);
  if (!settled) throw Error('Discord did not settle at a newer position. Read the channel before scrolling again.');
  signal.throwIfAborted();
  return 'moved';
}
