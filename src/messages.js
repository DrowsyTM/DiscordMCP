import { selectChannel, selectServer } from './navigation.js';
import { readConversation } from './media.js';

const timeline = 'main [data-list-id="chat-messages"]';
const results = 'section[aria-label="Search Results"]';
const searchBox = '[role="combobox"][contenteditable="true"][aria-label^="Search "]';

// Runs in the page. A search result and a timeline row can share element IDs.
// Resolve everything within the relevant list, including grouped author labels.
export function readMessages(root, { channelId, around, radius, search = false, mediaState }) {
  const selector = search ? '[role="article"][id^="search-result-"]' : 'li[id^="chat-messages-"]';
  let rows = [...root.querySelectorAll(selector)];
  if (!search) {
    if (rows.some(row => !row.id.startsWith(`chat-messages-${channelId}-`))) {
      throw Error('The displayed messages belong to a different channel.');
    }
    if (around) {
      const index = rows.findIndex(row => row.id === `chat-messages-${channelId}-${around}`);
      if (index < 0) throw Error('The selected message is no longer displayed.');
      rows = rows.slice(Math.max(0, index - radius), index + radius + 1);
    } else {
      const view = root.closest('[role="group"]').getBoundingClientRect();
      rows = rows.filter(row => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > view.top && bounds.top < view.bottom;
      });
    }
  }
  if (!rows.length) throw Error('No message rows are visible. Check the Discord window.');
  if (mediaState) {
    const ordered = rows.toReversed();
    if (around) ordered.unshift(...ordered.splice(ordered.findIndex(row => row.id.endsWith(`-${around}`)), 1));
    for (const row of ordered) {
      const id = row.id.split('-').at(-1);
      mediaState.discover(row, id, row.querySelector(`#message-accessories-${id}`));
    }
  }
  return rows.map(row => {
    const id = row.id.split('-').at(-1);
    const article = search ? row : row.querySelector('[role="article"]');
    const labels = article?.getAttribute('aria-labelledby')?.split(' ') ?? [];
    const authorId = labels.find(label => /^message-username-\d+$/.test(label));
    const author = row.querySelector(`#message-username-${id}`) ??
      (authorId && root.querySelector(`#${authorId}`));
    const content = row.querySelector(`#message-content-${id}`);
    const accessories = row.querySelector(`#message-accessories-${id}`);
    const message = {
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
    if (search) message.channel = row.closest('[role="group"]').getAttribute('aria-label');
    return message;
  });
}

function selectedServer(serverId) {
  return `[data-list-item-id="guildsnav___${serverId}"][aria-selected="true"]`;
}

async function activeChannel(page, serverId) {
  const selection = await page.evaluate(({ guild, prefix }) => {
    if (location.origin !== 'https://discord.com' || !document.querySelector(guild)) return null;
    const link = document.querySelector(`nav a[aria-current="page"][href^="${prefix}"]`);
    return link?.getAttribute('href').slice(prefix.length);
  }, { guild: selectedServer(serverId), prefix: `/channels/${serverId}/` });
  if (!selection || !/^\d+$/.test(selection)) throw Error('Select a text channel in the requested server first.');
  return selection;
}

async function conversation(page, serverId, channelId, options = {}) {
  const list = page.locator(timeline);
  const row = options.around ? `#chat-messages-${channelId}-${options.around}` : `li[id^="chat-messages-${channelId}-"]`;
  await list.locator(row).first().waitFor({ state: 'attached' });
  const { messages, images } = await readConversation(page, list, channelId, options, readMessages);
  if (await activeChannel(page, serverId) !== channelId) throw Error('Discord changed channels while reading.');
  return { server_id: serverId, channel_id: channelId, messages, images };
}

export async function readChannel(page, { server_id, channel_id }, signal) {
  await selectChannel(page, server_id, channel_id, signal);
  return conversation(page, server_id, channel_id);
}

export async function scrollChannel(page, { server_id, channel_id, direction }) {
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
      document.querySelector(selector).closest('[role="group"]').scrollTop !== top, { selector: timeline, top: view.top });
  }
  return conversation(page, server_id, channel_id);
}

export async function searchServer(page, { server_id, query }, signal) {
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
  const empty = await field.evaluate(el => [el.getAttribute('aria-label'), ''].includes(el.innerText.trim()));
  if (!empty) throw Error('Clear the unfinished search in the Discord window first.');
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
    filters: [...el.querySelectorAll('[class*="searchFilter_"]')].map(n => n.innerText.toLowerCase()),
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

export async function openResult(page, { server_id, message_id, radius }, signal) {
  const item = page.locator(`${results} li[role="listitem"] > [role="button"]`)
    .filter({ has: page.locator(`#search-result-${message_id}`) });
  if (!await item.count()) throw Error('The result is no longer in the search panel. Run search_server again.');
  await item.scrollIntoViewIfNeeded();
  await activeChannel(page, server_id);
  signal.throwIfAborted();
  // Activate Discord's result button itself. Hit-testing the centre of an
  // image result can target its media viewer instead of the result.
  await item.evaluate(button => button.click());
  const row = page.locator(`${timeline} li[id^="chat-messages-"][id$="-${message_id}"]`);
  await row.waitFor();
  const channelId = (await row.getAttribute('id')).split('-')[2];
  await page.locator(`nav a[aria-current="page"][href="/channels/${server_id}/${channelId}"]`).waitFor();
  return conversation(page, server_id, channelId, { around: message_id, radius });
}
