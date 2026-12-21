import { selectChannel, selectServer } from './navigation.ts';
import { readConversation, timelineMedia, type MediaState, type Preview } from './media.ts';
import { checkDialogs, unobstructed } from './dialogs.ts';
import { viewTimeout } from './browser.ts';
import { moveTimeline, scrollDirections } from './step.ts';
import { afterPaint, pageFunction, readWaitResult } from './page.ts';
import type { Frame, JSHandle, Page } from 'patchright-core';
import type { ChannelArgs, OpenResultArgs, ScrollArgs, SearchArgs } from './tools.ts';

export type ConversationOptions = { around?: string; radius?: number; repeat?: boolean };
type ReadOptions = ConversationOptions & {
  channelId?: string;
  search?: boolean;
  mediaState?: MediaState;
  probe?: boolean;
};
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

export const timeline = 'main [data-list-id="chat-messages"]';
const results = 'section[aria-label="Search Results"]';
const searchBox = '[role="combobox"][contenteditable="true"][aria-label^="Search "]';

// Runs in the page. A search result and a timeline row can share element IDs.
// Resolve everything within the relevant list, including grouped author labels.
export function readMessages(root: Element, { channelId, around, radius, search = false, mediaState, probe }: ReadOptions): Message[] {
  const selector = search ? '[role="article"][id^="search-result-"]' : 'li[id^="chat-messages-"]';
  let rows = [...root.querySelectorAll<HTMLElement>(selector)];
  let hit = -1;
  if (search) {
    rows = rows.filter(row => {
      const rect = row.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && row.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    });
  } else {
    if (rows.some(row => !row.id.startsWith(`chat-messages-${channelId}-`))) {
      if (probe) return [];
      throw Error('The displayed messages belong to a different channel.');
    }
    if (around) {
      const index = rows.findIndex(row => row.id === `chat-messages-${channelId}-${around}`);
      if (index < 0) throw Error('The selected message is no longer displayed.');
      if (radius === undefined) throw Error('A message radius is required.');
      const start = Math.max(0, index - radius);
      hit = index - start;
      rows = rows.slice(start, index + radius + 1);
    } else {
      const view = root.closest('[role="group"]')!.getBoundingClientRect();
      rows = rows.filter(row => {
        const bounds = row.getBoundingClientRect();
        return Math.min(bounds.bottom, view.bottom, innerHeight) > Math.max(bounds.top, view.top, 0) &&
          Math.min(bounds.right, view.right, innerWidth) > Math.max(bounds.left, view.left, 0) &&
          row.checkVisibility({ visibilityProperty: true, opacityProperty: true });
      });
    }
  }
  if (!rows.length) {
    if (probe) return [];
    throw Error('No message rows are visible. Check the channel or restart with --headed to inspect Discord.');
  }

  function readRow(row: HTMLElement) {
    const id = row.id.slice(row.id.lastIndexOf('-') + 1);
    const article = search ? row : row.querySelector('[role="article"]');
    const labels = article?.getAttribute('aria-labelledby')?.split(' ') ?? [];
    const authorId = labels.find(label => /^message-username-\d+$/.test(label));
    const author = row.querySelector<HTMLElement>(`#message-username-${id}`) ??
      (authorId ? root.querySelector<HTMLElement>(`#${authorId}`) : null);
    const content = row.querySelector<HTMLElement>(`#message-content-${id}`);
    const accessories = row.querySelector<HTMLElement>(`#message-accessories-${id}`);
    mediaState?.discover(row, id, accessories);
    const message: Message = {
      id,
      author: author?.innerText.split('\n')[0] ?? null,
      timestamp: row.querySelector(`#message-timestamp-${id}`)?.getAttribute('datetime') ?? null,
      content: content?.innerText ?? (article ? '' : row.innerText)
    };
    const attachments = accessories?.innerText;
    if (attachments?.trim()) message.attachments = attachments;
    const media = [content, accessories].flatMap(part => part ? [...part.querySelectorAll('img')] : [])
      .filter(img => img.getClientRects().length)
      .map(img => img.alt || img.getAttribute('aria-label') || 'Image');
    if (media.length) message.media = media;
    if (search) message.channel = row.closest('[role="group"]')!.getAttribute('aria-label');
    return message;
  }

  if (!mediaState) return rows.map(readRow);
  // Discover tiles in capture order (hit, then newest first), but return
  // messages in timeline order. Each row and its accessories are read once.
  const messages = new Array<Message>(rows.length);
  if (hit >= 0) messages[hit] = readRow(rows[hit]);
  for (let i = rows.length - 1; i >= 0; i--) {
    if (i !== hit) messages[i] = readRow(rows[i]);
  }
  return messages;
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

// Labels, attachment slots and pane edges must come from the same render,
// including when a loading gallery expands during settlement.
export const readView = pageFunction((list: Element, options: ReadOptions) => ({
  can_scroll: options.around ? undefined : scrollDirections(list),
  messages: readMessages(list, options)
}), readMessages, scrollDirections);

async function conversation(
  page: Page, serverId: string, channelId: string, options: ConversationOptions = {}, onSettled?: () => Promise<void>
) {
  const list = page.locator(timeline);
  const row = options.around ? `#chat-messages-${channelId}-${options.around}` : `li[id^="chat-messages-${channelId}-"]`;
  await list.locator(row).first().waitFor({ state: 'attached' });
  const view = await readConversation(page, list, channelId, options, readView, onSettled);
  if (await activeChannel(page, serverId) !== channelId) throw Error('Discord changed channels while reading.');
  return { server_id: serverId, channel_id: channelId, ...view };
}

export async function readChannel(page: Page, { server_id, channel_id }: ChannelArgs, signal: AbortSignal) {
  signal.throwIfAborted();
  await selectChannel(page, server_id, channel_id, signal);
  return conversation(page, server_id, channel_id);
}

export async function scrollChannel(page: Page, args: ScrollArgs, signal: AbortSignal) {
  const { server_id, channel_id } = args;
  signal.throwIfAborted();
  if (await activeChannel(page, server_id) !== channel_id) throw Error('Open the requested channel with read_channel before scrolling.');
  const step = await page.locator(timeline).evaluate(moveTimeline, args, { signal });
  signal.throwIfAborted();
  await checkDialogs(page, signal);
  if (step === 'blocked') throw Error('The conversation is not visible. Open it with read_channel before scrolling.');
  if (step === 'unsettled') throw Error('Discord did not settle after scrolling. Read the channel before scrolling again.');
  if (step === 'moved') await forgetJump(page);
  signal.throwIfAborted();
  return conversation(page, server_id, channel_id);
}

type AwaitedSearch = 'dialog' | null | { count_label: string; messages: Message[] };

// Runs in the page. Read the heading and rows together so a render cannot
// mix two result states. An incomplete render keeps the same deadline.
function searchFrame(selector: string, painted = false): AwaitedSearch | Promise<AwaitedSearch> {
  const visible = (el: HTMLElement) => el.offsetWidth > 0 && el.offsetHeight > 0 &&
    el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  if ([...document.querySelectorAll<HTMLElement>('[role="dialog"],[role="alertdialog"],dialog[open]')].some(visible)) return 'dialog';
  const panel = document.querySelector(selector);
  const header = panel?.querySelector<HTMLElement>('header');
  if (!panel || !header || !visible(header) || panel.ariaBusy === 'true') return null;
  const status = header.querySelector<HTMLElement>('[role="status"]');
  const count_label = header.innerText.split('\n')[0];
  if (status && visible(status) && /^(?:No|0) Results?$/i.test(status.innerText.trim())) {
    return { count_label, messages: [] };
  }
  const list = panel.querySelector('#search-results');
  if (!list || list.ariaBusy === 'true' || !count_label || /searching|loading/i.test(count_label)) return null;
  const total = /^([\d,]+) Results?$/i.exec(count_label.trim());
  // Discord reports the total across pages but mounts at most 25 hits.
  const expected = total ? Math.min(25, Number(total[1].replaceAll(',', ''))) : 1;
  // Hidden result shells can precede the articles by many paints. Start the
  // label wait when the full page is visible, not when its IDs first exist.
  if (!expected) return null;
  const rows = list.querySelectorAll<HTMLElement>('[role="article"][id^="search-result-"]');
  if (rows.length < expected) return null;
  if (!painted) {
    let shown = 0;
    for (const row of rows) if (visible(row) && ++shown === expected) break;
    if (shown < expected) return null;
    // Discord mounts image labels on the paint after the articles. Wait
    // through one full render cycle, then recheck the entire page.
    return afterPaint().then(() => searchFrame(selector, true));
  }
  const messages = readMessages(list, { search: true, probe: true });
  return messages.length >= expected ? { count_label, messages } : null;
}

const evaluateSearch = pageFunction(searchFrame, readMessages, afterPaint);

const submittedSearch = new WeakMap<Page, JSHandle<ReturnType<typeof searchDraft>>>();
const unfinishedSearch = 'Clear the unfinished search in the Discord window first (restart with --headed if needed).';

type SearchScope = { guild: string; path: string; query: string };

// Bind cleanup to the original editor and scope, not a locator that could now
// refer to another draft. Never press Enter or send a page-wide delete.
function searchDraft(field: HTMLElement, { guild, path, query }: SearchScope) {
  const inScope = (channel: string) => location.origin === 'https://discord.com' && field.isConnected &&
    document.querySelector(guild) && document.querySelector(`nav a[aria-current="page"][href="${channel}"]`);
  const focused = () => document.activeElement === field && inScope(path);
  // Native chips insert line breaks around answers and use nonbreaking spaces.
  const normalize = (s: string) => s.replace(/[\n\uFEFF]/g, '').replaceAll('\u00a0', ' ').trim();
  const requested = normalize(query);
  const matches = () => normalize(field.innerText) === requested;
  function actionable(el: Element | null): el is HTMLElement {
    if (!(el instanceof HTMLElement) || el.closest('[inert],:disabled,[aria-disabled="true"]') ||
        !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }
  function clear(channel: string) {
    const button = field.nextElementSibling;
    if (!matches() || !inScope(channel) || !button?.matches('[role="button"]') || !actionable(button)) return false;
    button.click();
    return true;
  }
  // Discord consumes beforeinput to turn operators into chips. A second edit
  // or a blur relinquishes ownership even if the same text later reappears.
  const edits = new AbortController();
  let inserted = false;
  let submitted = false;
  const operators = query.toLowerCase().match(/(?<!\S)(?:in|from|mentions|has|before|after|during|on|pinned):/g) ?? [];
  const expected = operators.sort().join(' ');
  const deadline = performance.now() + 1500;
  return {
    // Jump can change channels without closing the server's search panel.
    dismiss(currentPath: string) {
      const owned = !edits.signal.aborted;
      edits.abort();
      return owned && clear(currentPath);
    },
    begin() {
      if (!focused()) return 'scope';
      const text = field.innerText.trim();
      if (text && text !== field.getAttribute('aria-label')) return 'busy';
      field.addEventListener('beforeinput', event => {
        if (!inserted && event.isTrusted && event.inputType === 'insertText' && event.data === query) inserted = true;
        else edits.abort();
      }, { capture: true, signal: edits.signal });
      field.addEventListener('blur', () => { if (!submitted) edits.abort(); }, { signal: edits.signal });
      return 'empty';
    },
    status(submit = false) {
      if (!inserted || edits.signal.aborted || !focused()) return 'changed';
      const filters = [...field.querySelectorAll<HTMLElement>('[class*="searchFilter_"]')];
      const resolved = filters.length === field.querySelectorAll('[class*="searchAnswer_"]').length &&
        filters.map(el => el.innerText.toLowerCase()).sort().join(' ') === expected;
      const menu = document.getElementById(field.getAttribute('aria-controls') ?? '');
      const option = menu && [...menu.querySelectorAll<HTMLElement>('[role="option"]')].find(el =>
        /^Search for/i.test(el.innerText) && actionable(el));
      if (resolved && option && matches()) {
        if (submit) {
          submitted = true;
          field.addEventListener('input', () => edits.abort(), { signal: edits.signal });
          option.click();
        }
        return 'ready';
      }
      if (performance.now() >= deadline) return resolved && matches() ? 'suggestion' : 'unresolved';
    },
    cancel() {
      const owned = !edits.signal.aborted;
      edits.abort();
      if (inserted && owned && focused()) clear(path);
    }
  };
}

async function submitSearch(page: Page, scope: SearchScope, signal: AbortSignal) {
  const panel = page.locator(results);
  // A previous results panel can remain open while the user edits the field.
  const previous = submittedSearch.get(page);
  submittedSearch.delete(page);
  try {
    if (await panel.isVisible()) {
      signal.throwIfAborted();
      if (!previous || !await previous.evaluate((d, path) => d.dismiss(path), scope.path)) throw Error(unfinishedSearch);
      await panel.waitFor({ state: 'detached', signal });
    }
  } finally {
    await previous?.dispose();
  }
  const field = page.locator(searchBox);
  await field.click({ signal });
  signal.throwIfAborted();
  const draft = await field.evaluateHandle(searchDraft, scope, { signal });
  let submitted = false;
  try {
    const initial = await draft.evaluate(d => d.begin());
    if (initial === 'busy') throw Error(unfinishedSearch);
    if (initial !== 'empty') throw Error('Search focus changed before entering the query.');
    signal.throwIfAborted();
    await page.keyboard.insertText(scope.query);
    const ready = await page.waitForFunction(d => d.status(), draft, { signal });
    const status = await readWaitResult(ready);
    if (status === 'unresolved') throw Error('Discord did not resolve the search filters. Check the channel, user or operator.');
    if (status === 'suggestion') throw Error('Discord is asking for a search suggestion. Check the exact channel name in list_channels before searching.');
    if (status !== 'ready') throw Error('Search input, focus or scope changed. Check the open channel before searching.');
    await checkDialogs(page, signal);
    signal.throwIfAborted();
    // Select the search action, never Enter: if focus moves to chat, Enter sends.
    submitted = await draft.evaluate(d => d.status(true) === 'ready');
    if (!submitted) throw Error('Search input or scope changed before submission.');
    submittedSearch.set(page, draft);
  } finally {
    if (!submitted) await draft.evaluate(d => d.cancel()).finally(() => draft.dispose());
  }
}

export async function searchServer(page: Page, { server_id, query }: SearchArgs, signal: AbortSignal) {
  await selectServer(page, server_id, signal);
  const channelId = await activeChannel(page, server_id);
  await submitSearch(page, { guild: selectedServer(server_id), path: `/channels/${server_id}/${channelId}`, query }, signal);

  // Locator polling backs off. Observe each paint instead, sharing the same
  // deadline with any Nitro dismissal. Never submit a second time.
  const budget = AbortSignal.any([signal, AbortSignal.timeout(viewTimeout)]);
  for (;;) {
    const ready = await page.waitForFunction(evaluateSearch, results, { signal: budget });
    const snapshot = await readWaitResult(ready);
    await checkDialogs(page, budget);
    budget.throwIfAborted();
    if (!snapshot || snapshot === 'dialog') continue;
    if (await activeChannel(page, server_id) !== channelId) throw Error('Discord changed channels during search.');
    return { server_id, query, ...snapshot };
  }
}

type JumpState = {
  position(channel: string, remember?: boolean): boolean;
  paintBy: number;
  watch: AbortController;
};

// Runs in the page. Retain identity, not detached rows, text or pixels.
function jump(button: HTMLElement, { id, server, timeline, results }: { id: string; server: string; timeline: string; results: string }): JumpState {
  if (location.origin !== 'https://discord.com' ||
      !document.querySelector(`[data-list-item-id="guildsnav___${server}"][aria-selected="true"]`) ||
      !document.querySelector(`nav a[aria-current="page"][href^="/channels/${server}/"]`)) {
    throw Error('The server changed before opening the search result.');
  }
  const nodes = new WeakSet<Element>([button.closest(results)!, button, button.querySelector(`#search-result-${id}`)!]);
  const watch = new AbortController();
  let bounds: number[];
  function position(channel: string, remember = false) {
    const hits = document.querySelectorAll(`${results} #search-result-${id}`);
    const item = hits[0]?.closest('li[role="listitem"] > [role="button"]');
    const rows = document.querySelectorAll(`${timeline} #chat-messages-${channel}-${id}`);
    const row = rows[0];
    const pane = row?.closest('[role="group"]');
    if (watch.signal.aborted || hits.length !== 1 || !nodes.has(hits[0].closest(results)!) ||
        !nodes.has(hits[0]) || !item || !nodes.has(item) ||
        !item.checkVisibility({ visibilityProperty: true }) || !hits[0].checkVisibility({ visibilityProperty: true }) ||
        rows.length !== 1 || !pane || !row.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    const rect = row.getBoundingClientRect();
    const view = pane.getBoundingClientRect();
    if (Math.min(rect.bottom, view.bottom, innerHeight) <= Math.max(rect.top, view.top, 0) ||
        Math.min(rect.right, view.right, innerWidth) <= Math.max(rect.left, view.left, 0)) return false;
    const geometry = [pane.scrollTop, rect.x, rect.y, rect.width, rect.height,
      view.x, view.y, view.width, view.height, innerWidth, innerHeight];
    if (remember) {
      nodes.add(row);
      nodes.add(pane);
      bounds = geometry;
      // Even a scroll away and back invalidates the jump.
      pane.addEventListener('scroll', () => watch.abort(), { signal: watch.signal });
      return true;
    }
    return nodes.has(row) && nodes.has(pane) && geometry.every((value, index) => value === bounds[index]);
  }
  button.click();
  return { position, watch, paintBy: performance.now() + 100 };
}

type Jump = {
  server: string;
  channel: string;
  id: string;
  state: JSHandle<JumpState>;
  captured: boolean;
  onNavigate: (frame: Frame) => void;
};
const jumps = new WeakMap<Page, Jump>();

type JumpView = OpenResultArgs & { channel: string; timeline: string; fresh: 'text' | 'photo' | false };

// Runs in Chromium. A fresh click may have changed the channel, rows or
// media; a miss here resumes the same Jump, never activates the result again.
async function jumpView(state: JumpState, input: JumpView): Promise<Message[] | null> {
  const { server_id, channel, message_id: around, radius, timeline, fresh } = input;
  const lists = document.querySelectorAll(timeline);
  if (lists.length !== 1) return null;
  const list = lists[0];
  function current() {
    const [, route, server, selected] = location.pathname.split('/');
    return location.origin === 'https://discord.com' && route === 'channels' && server === server_id &&
      selected === channel && list.isConnected &&
      document.querySelector(`[data-list-item-id="guildsnav___${server_id}"][aria-selected="true"]`) &&
      document.querySelector('nav a[aria-current="page"]')?.getAttribute('href') === `/channels/${server_id}/${channel}` &&
      unobstructed() && (fresh || state.position(channel));
  }
  if (!current()) return null;
  const mediaState = timelineMedia(list, channel);
  const options = { channelId: channel, around, radius, probe: true };
  if (!list.querySelector(`#chat-messages-${channel}-${around}`)) return null;
  const messages = readMessages(list, { ...options, mediaState });
  if (!messages.length) return null;
  if (fresh === 'text') return !mediaState.count && state.position(channel, true) ? messages : null;
  if (!mediaState.count) return fresh ? null : messages;

  const posts = new Map(messages.map(message => [message.id, message]));
  if (fresh || mediaState.settling(around)) {
    const omissions = await mediaState.clippedJump(around, 500);
    if (!omissions || !current()) return null;
    const latest = readMessages(list, options);
    if (JSON.stringify(latest) !== JSON.stringify(messages)) return null;
    if (fresh && !state.position(channel, true)) return null;
    for (const { id, position, omitted } of omissions) (posts.get(id)!.previews ??= []).push({ position, omitted });
  } else {
    // The initial text read can precede the first paint of a delayed Jump.
    if (performance.now() < state.paintBy) return null;
    for (const [index, item] of mediaState.bind().entries()) {
      const check = mediaState.inspect(index);
      if (!('omitted' in check) || (check.omitted !== 'outside_view' && !item.unavailable)) return null;
      (posts.get(item.id)!.previews ??= []).push({ position: item.position, omitted: check.omitted });
    }
  }
  return messages;
}

const evaluateJump = pageFunction(jumpView, unobstructed, readMessages, timelineMedia);

export async function readRememberedResult(page: Page, args: OpenResultArgs) {
  const last = jumps.get(page);
  if (!last || last.server !== args.server_id || last.id !== args.message_id) return null;
  const input: JumpView = { ...args, channel: last.channel, timeline, fresh: false };
  const messages = await last.state.evaluate(evaluateJump, input);
  if (!messages || jumps.get(page) !== last) return null;
  return JSON.stringify({ server_id: args.server_id, channel_id: last.channel, messages });
}

// Ownership of the remote handle moves from openResult to the page until a
// new document replaces it or an action invalidates the remembered position.
function rememberJump(page: Page, state: JSHandle<JumpState>, server: string, channel: string, id: string) {
  const onNavigate = (frame: Frame) => {
    if (frame !== page.mainFrame()) return;
    page.off('framenavigated', onNavigate);
    jumps.delete(page);
    void state.dispose();
  };
  page.on('framenavigated', onNavigate);
  jumps.set(page, { server, channel, id, state, onNavigate, captured: false });
}

export async function forgetJump(page: Page, unlessReading?: ChannelArgs) {
  const last = jumps.get(page);
  if (!last || (last.server === unlessReading?.server_id && last.channel === unlessReading.channel_id)) return;
  jumps.delete(page);
  page.off('framenavigated', last.onNavigate);
  try {
    await last.state.evaluate(s => s.watch.abort());
  } finally {
    await last.state.dispose();
  }
}

// Reuse the position, never the previous answer. A text-only Jump may have
// returned before the highlight was painted, so only skip that wait after capture.
async function rereadJump(page: Page, last: Jump, radius: number, signal: AbortSignal) {
  const { server, channel, id, state, captured } = last;
  const unchanged = () => state.evaluate((s, channel) => s.position(channel), channel);
  if (!await unchanged()) return null;
  signal.throwIfAborted();
  const result = await conversation(page, server, channel, { around: id, radius, repeat: captured });
  if (!await unchanged()) return null;
  signal.throwIfAborted();
  if (result.images.length) last.captured = true;
  return result;
}

export async function openResult(page: Page, { server_id, message_id, radius }: OpenResultArgs, signal: AbortSignal) {
  signal.throwIfAborted();
  const item = page.locator(`${results} li[role="listitem"] > [role="button"]`)
    .filter({ has: page.locator(`#search-result-${message_id}`) });
  let pending: JSHandle<JumpState> | undefined;
  let keep = false;
  try {
    if (!await item.isVisible()) throw Error('The result is no longer in the search panel. Run search_server again.');
    const last = jumps.get(page);
    const current = await activeChannel(page, server_id);
    // Other hits may need a real channel transition or panel scroll.
    const visibleText = !last && radius === 0 && await item.evaluate((button, { current, message_id, timeline }) => {
      const row = document.querySelector(`${timeline} #chat-messages-${current}-${message_id}`);
      const pane = row?.closest('[role="group"]');
      if (!row || !pane || row.querySelector(`#message-accessories-${message_id} :is(img, video)`)) return false;
      const view = pane.getBoundingClientRect(), rect = row.getBoundingClientRect();
      const r = button.getBoundingClientRect();
      return rect.top >= view.top && rect.bottom <= view.bottom && r.top >= 0 && r.bottom <= innerHeight &&
        button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }, { current, message_id, timeline });
    signal.throwIfAborted();
    if (last?.server === server_id && last.channel === current && last.id === message_id) {
      const result = await rereadJump(page, last, radius, signal);
      if (result) {
        keep = true;
        return result;
      }
    }
    // Only a fresh Jump may move the search panel.
    signal.throwIfAborted();
    if (!visibleText) await item.scrollIntoViewIfNeeded();
    if (last) {
      await forgetJump(page);
      await activeChannel(page, server_id);
    }
    signal.throwIfAborted();
    // Activate Discord's result button itself. Hit-testing the centre of an
    // image result can target its media viewer instead of the result.
    const state = await item.evaluateHandle(jump, { id: message_id, server: server_id, timeline, results });
    pending = state;
    const remember = (channel: string) => {
      rememberJump(page, state, server_id, channel, message_id);
      pending = undefined;
    };
    if (radius === 0) {
      const input: JumpView = { server_id, channel: current, message_id, radius, timeline, fresh: visibleText ? 'text' : 'photo' };
      const messages = await state.evaluate(evaluateJump, input);
      signal.throwIfAborted();
      if (messages) {
        remember(current);
        keep = true;
        return { server_id, channel_id: current, messages, images: [] };
      }
    }
    const row = page.locator(`${timeline} li[id^="chat-messages-"][id$="-${message_id}"]`);
    await row.waitFor();
    const channel = (await row.getAttribute('id'))!.split('-')[2];
    await page.locator(`nav a[aria-current="page"][href="/channels/${server_id}/${channel}"]`).waitFor();
    // Discord can move the timeline while painting the jump. Track its
    // destination after that transition, but before the first screenshot.
    const result = await conversation(page, server_id, channel, { around: message_id, radius }, async () => {
      if (!await state.evaluate((s, id) => s.position(id, true), channel)) return;
      remember(channel);
    });
    signal.throwIfAborted();
    const saved = jumps.get(page);
    if (saved && await state.evaluate((s, id) => s.position(id), channel)) {
      saved.captured = result.images.length > 0;
      keep = true;
    }
    return result;
  } finally {
    if (!keep) {
      await pending?.dispose();
      await forgetJump(page);
    }
  }
}
