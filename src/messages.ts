import { selectChannel, selectServer } from './navigation.ts';
import { readConversation, type MediaState, type Preview } from './media.ts';
import type { Page } from 'playwright-core';
import type { ChannelArgs, OpenResultArgs, ScrollArgs, SearchArgs } from './tools.ts';

export type ConversationOptions = { around?: string; radius?: number };
type ReadOptions = ConversationOptions & { channelId?: string; search?: boolean; mediaState?: MediaState };
type Message = {
  id: string;
  author: string | null;
  timestamp: string | null;
  content: string;
  attachments?: string;
  media?: string[];
  channel?: string | null;
  previews?: Preview[];
};

const timeline = 'main [data-list-id="chat-messages"]';
const results = 'section[aria-label="Search Results"]';
const searchBox = '[role="combobox"][contenteditable="true"][aria-label^="Search "]';

// Runs in the page. A search result and a timeline row can share element IDs.
// Resolve everything within the relevant list, including grouped author labels.
export function readMessages(root: Element, { channelId, around, radius, search = false, mediaState }: ReadOptions): Message[] {
  const selector = search ? '[role="article"][id^="search-result-"]' : 'li[id^="chat-messages-"]';
  let rows = [...root.querySelectorAll<HTMLElement>(selector)];
  if (!search) {
    if (rows.some(row => !row.id.startsWith(`chat-messages-${channelId}-`))) {
      throw Error('The displayed messages belong to a different channel.');
    }
    if (around) {
      const index = rows.findIndex(row => row.id === `chat-messages-${channelId}-${around}`);
      if (index < 0) throw Error('The selected message is no longer displayed.');
      if (radius === undefined) throw Error('A message radius is required.');
      rows = rows.slice(Math.max(0, index - radius), index + radius + 1);
    } else {
      const view = root.closest('[role="group"]')!.getBoundingClientRect();
      rows = rows.filter(row => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > view.top && bounds.top < view.bottom;
      });
    }
  }
  if (!rows.length) throw Error('No message rows are visible. Check the channel or restart with --headed to inspect Discord.');
  if (mediaState) {
    const ordered = rows.toReversed();
    if (around) ordered.unshift(...ordered.splice(ordered.findIndex(row => row.id.endsWith(`-${around}`)), 1));
    for (const row of ordered) {
      const id = row.id.slice(row.id.lastIndexOf('-') + 1);
      mediaState.discover(row, id, row.querySelector(`#message-accessories-${id}`));
    }
  }
  return rows.map(row => {
    const id = row.id.slice(row.id.lastIndexOf('-') + 1);
    const article = search ? row : row.querySelector('[role="article"]');
    const labels = article?.getAttribute('aria-labelledby')?.split(' ') ?? [];
    const authorId = labels.find(label => /^message-username-\d+$/.test(label));
    const author = row.querySelector<HTMLElement>(`#message-username-${id}`) ??
      (authorId ? root.querySelector<HTMLElement>(`#${authorId}`) : null);
    const content = row.querySelector<HTMLElement>(`#message-content-${id}`);
    const accessories = row.querySelector<HTMLElement>(`#message-accessories-${id}`);
    const message: Message = {
      id,
      author: author?.innerText.split('\n')[0] ?? null,
      timestamp: row.querySelector(`#message-timestamp-${id}`)?.getAttribute('datetime') ?? null,
      content: content?.innerText ?? (article ? '' : row.innerText)
    };
    if (accessories?.innerText.trim()) message.attachments = accessories.innerText;
    const media = [content, accessories].flatMap(part => part ? [...part.querySelectorAll('img')] : [])
      .filter(img => img.getClientRects().length)
      .map(img => img.alt || img.getAttribute('aria-label') || 'Image');
    if (media.length) message.media = media;
    if (search) message.channel = row.closest('[role="group"]')!.getAttribute('aria-label');
    return message;
  });
}

function selectedServer(serverId: string) {
  return `[data-list-item-id="guildsnav___${serverId}"][aria-selected="true"]`;
}

async function activeChannel(page: Page, serverId: string) {
  const selection = await page.evaluate(({ guild, prefix }) => {
    if (location.origin !== 'https://discord.com' || !document.querySelector(guild)) return null;
    const link = document.querySelector(`nav a[aria-current="page"][href^="${prefix}"]`);
    return link?.getAttribute('href')?.slice(prefix.length);
  }, { guild: selectedServer(serverId), prefix: `/channels/${serverId}/` });
  if (!selection || !/^\d+$/.test(selection)) throw Error('Select a text channel in the requested server first.');
  return selection;
}

async function conversation(page: Page, serverId: string, channelId: string, options: ConversationOptions = {}) {
  const list = page.locator(timeline);
  const row = options.around ? `#chat-messages-${channelId}-${options.around}` : `li[id^="chat-messages-${channelId}-"]`;
  await list.locator(row).first().waitFor({ state: 'attached' });
  const { messages, images } = await readConversation(page, list, channelId, options, readMessages);
  if (await activeChannel(page, serverId) !== channelId) throw Error('Discord changed channels while reading.');
  return { server_id: serverId, channel_id: channelId, messages, images };
}

export async function readChannel(page: Page, { server_id, channel_id }: ChannelArgs, signal: AbortSignal) {
  await selectChannel(page, server_id, channel_id, signal);
  return conversation(page, server_id, channel_id);
}

export async function scrollChannel(page: Page, { server_id, channel_id, direction }: ScrollArgs) {
  if (await activeChannel(page, server_id) !== channel_id) throw Error('Open the requested channel with read_channel before scrolling.');
  const pane = page.locator('main [role="group"]').filter({ has: page.locator('[data-list-id="chat-messages"]') }).last();
  const view = await pane.evaluate(el => {
    const { x, y, height, width } = el.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2, height, top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
  });
  const up = direction === 'older';
  if (up ? view.top > 0 : view.top < view.max - 1) {
    await page.mouse.move(view.x, view.y);
    await page.mouse.wheel(0, Math.round(view.height * (up ? -0.8 : 0.8)));
    await page.waitForFunction(({ selector, top }) =>
      document.querySelector(selector)!.closest('[role="group"]')!.scrollTop !== top, { selector: timeline, top: view.top });
  }
  return conversation(page, server_id, channel_id);
}

export async function searchServer(page: Page, { server_id, query }: SearchArgs, signal: AbortSignal) {
  await selectServer(page, server_id, signal);
  const channelId = await activeChannel(page, server_id);
  const field = page.locator(searchBox);
  const panel = page.locator(results);
  // Dismiss the previous search first: stale hits must not satisfy the wait.
  if (await panel.isVisible()) {
    await page.locator(`${searchBox} + [role="button"]`).click();
    await panel.waitFor({ state: 'detached' });
  }
  await field.click();
  const empty = await field.evaluate((el: HTMLElement) => [el.getAttribute('aria-label'), ''].includes(el.innerText.trim()));
  if (!empty) throw Error('Clear the unfinished search in the Discord window first (restart with --headed if needed).');
  if (await activeChannel(page, server_id) !== channelId || !await field.evaluate(el => document.activeElement === el)) {
    throw Error('Search focus changed before entering the query.');
  }
  signal.throwIfAborted();
  await page.keyboard.insertText(query);
  // Use the search menu, never Enter: if focus moves to chat, Enter sends.
  const menuId = await field.getAttribute('aria-controls');
  if (!menuId) throw Error('Discord did not open its search menu.');
  const submit = page.locator(`[id="${menuId}"] [role="option"]`).filter({ hasText: /^Search for/i }).first();
  const menu = page.locator(`[id="${menuId}"]`);
  await menu.getByRole('option').first().waitFor();
  const applied = await field.evaluate(el => ({
    active: el === document.activeElement,
    filters: [...el.querySelectorAll<HTMLElement>('[class*="searchFilter_"]')].map(n => n.innerText.toLowerCase()),
    answers: el.querySelectorAll('[class*="searchAnswer_"]').length
  }));
  const operators = query.toLowerCase().match(/(?<!\S)(?:in|from|mentions|has|before|after|during|pinned):/g) ?? [];
  if (!applied.active || applied.answers !== applied.filters.length ||
      operators.sort().join(' ') !== applied.filters.sort().join(' ')) {
    throw Error('Discord did not resolve the search filters. Check the channel, user or operator.');
  }
  if (!await submit.isVisible()) {
    throw Error('Discord is asking for a search suggestion. Check the exact channel name in list_channels before searching.');
  }
  if (await activeChannel(page, server_id) !== channelId) throw Error('The search scope changed before submission.');
  signal.throwIfAborted();
  await submit.click();
  const hits = panel.locator('#search-results');
  const articles = hits.locator('[id^="search-result-"][role="article"]');
  const emptyResults = panel.locator('header [role="status"]').filter({ hasText: /^(?:No|0) Results?$/i });
  await articles.or(emptyResults).first().waitFor();
  const messages = await articles.count() ? await hits.evaluate(readMessages, { search: true }) : [];
  if (await activeChannel(page, server_id) !== channelId) throw Error('Discord changed channels during search.');
  const heading = await panel.locator('header').innerText();
  return { server_id, query, count_label: heading.split('\n')[0], messages };
}

export async function openResult(page: Page, { server_id, message_id, radius }: OpenResultArgs, signal: AbortSignal) {
  const item = page.locator(`${results} li[role="listitem"] > [role="button"]`)
    .filter({ has: page.locator(`#search-result-${message_id}`) });
  if (!await item.count()) throw Error('The result is no longer in the search panel. Run search_server again.');
  await item.scrollIntoViewIfNeeded();
  await activeChannel(page, server_id);
  signal.throwIfAborted();
  // Activate Discord's result button itself. Hit-testing the centre of an
  // image result can target its media viewer instead of the result.
  await item.evaluate((button: HTMLElement) => button.click());
  const row = page.locator(`${timeline} li[id^="chat-messages-"][id$="-${message_id}"]`);
  await row.waitFor();
  const channelId = (await row.getAttribute('id'))!.split('-')[2];
  await page.locator(`nav a[aria-current="page"][href="/channels/${server_id}/${channelId}"]`).waitFor();
  return conversation(page, server_id, channelId, { around: message_id, radius });
}
