import type { Page } from 'playwright-core';
import { timelineMedia } from './media.ts';
import { readMessages, timeline } from './messages.ts';
import { channelSelectors, readSidebar } from './navigation.ts';
import type { ChannelArgs, ListChannelsArgs, ScrollArgs } from './tools.ts';

type Request = ListChannelsArgs | ChannelArgs | ScrollArgs;
type Snapshot = typeof channelSelectors & { timeline: string; args: Request };

// Pure observation in one render. A null result leaves all interaction, waits
// and screenshots to the normal tool, including dismissal of known dialogs.
function currentView({ guildTree, guild, sidebar, readable, category, timeline, args }: Snapshot): string | null {
  const { server_id } = args;
  const prefix = `/channels/${server_id}/`;
  if (location.origin !== 'https://discord.com' || !location.pathname.startsWith(prefix) ||
      document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open], form input[type="password"]') ||
      !document.querySelector(`${guildTree} [role="treeitem"]`)?.checkVisibility()) return null;
  // Native selectors don't pierce shadow roots. Defer to Playwright's
  // dialog checks if any part of the page needs shadow traversal.
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  while (walker.nextNode()) if ((walker.currentNode as Element).shadowRoot) return null;

  const servers = document.querySelectorAll(`${guildTree} ${guild}[data-list-item-id="guildsnav___${server_id}"]`);
  const panels = document.querySelectorAll(sidebar);
  if (servers.length !== 1 || servers[0].getAttribute('aria-selected') !== 'true' || panels.length !== 1 ||
      document.querySelectorAll(`${guildTree} ${guild}[aria-selected="true"]`).length !== 1) return null;
  const panel = panels[0];
  if (panel.querySelector(`a[href^="/channels/"]:not([href^="${prefix}"])`)) return null;

  function visible(item: Element) {
    const rect = item.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && item.checkVisibility({ visibilityProperty: true });
  }
  if (!('channel_id' in args)) {
    const items: HTMLElement[] = [];
    for (const item of panel.querySelectorAll<HTMLElement>(`${category}, a[href^="${prefix}"]`)) {
      // Playwright also considers visible descendants of display:contents.
      if (getComputedStyle(item).display === 'contents') return null;
      if (visible(item)) items.push(item);
    }
    if (!items.some(item => item.tagName === 'A')) return null;
    return JSON.stringify(readSidebar(items, { serverId: server_id, readable }));
  }

  const { channel_id } = args;
  const links = panel.querySelectorAll(`a[href="${prefix}${channel_id}"]${readable}`);
  const lists = document.querySelectorAll(timeline);
  if (location.pathname.split('/')[3] !== channel_id || links.length !== 1 || !visible(links[0]) ||
      links[0] !== document.querySelector(`nav a[aria-current="page"][href^="${prefix}"]`) ||
      panel.querySelectorAll('a[aria-current="page"]').length !== 1 || lists.length !== 1) return null;
  const list = lists[0];
  const pane = list.closest('[role="group"]');
  if (!pane || !visible(pane)) return null;
  if ('direction' in args && (args.direction === 'older' ? pane.scrollTop > 0 :
      pane.scrollTop < pane.scrollHeight - pane.clientHeight - 1)) return null;

  const mediaState = timelineMedia(list, channel_id);
  const messages = readMessages(list, { channelId: channel_id, mediaState, probe: true });
  if (!messages.length) return null;
  if (mediaState.count) {
    if (mediaState.settling()) return null;
    const posts = new Map(messages.map(message => [message.id, message]));
    for (const [index, item] of mediaState.bind().entries()) {
      if (item.unavailable) return null;
      const check = mediaState.inspect(index);
      if (!('omitted' in check) || check.omitted !== 'outside_view') return null;
      (posts.get(item.id)!.previews ??= []).push({ position: item.position, omitted: check.omitted });
    }
  }
  return JSON.stringify({ server_id, channel_id, messages });
}

// Playwright serializes only the evaluated function, not its imports. Bundle
// the same local readers used on the slow path once. All data travels as args.
const evaluateView = new Function('input', `"use strict";
  ${readSidebar}
  ${readMessages}
  ${timelineMedia}
  return (${currentView})(input);
`) as typeof currentView;

export async function readCurrentView(page: Page, args: Request) {
  if ('expand_categories' in args && args.expand_categories) return null;
  return page.evaluate(evaluateView, { ...channelSelectors, timeline, args });
}
