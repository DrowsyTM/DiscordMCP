import { setTimeout as delay } from 'node:timers/promises';
import type { ImageContent } from '@modelcontextprotocol/sdk/types.js';
import type { JSHandle, Locator, Page } from 'playwright-core';
import { encodePreview } from './encode.ts';
import type { readView, ConversationOptions } from './messages.ts';

export type MediaState = ReturnType<typeof timelineMedia>;

type Omission = 'unavailable' | 'hidden' | 'outside_view';
export type Preview = {
  position: number;
  omitted?: Omission | 'budget';
  block_index?: number;
  frame_count?: number;
  kind?: 'image' | 'gif_still' | 'gif_samples';
};

type Candidate = {
  pending?: boolean;
  placeholder?: Element;
  media?: HTMLImageElement | HTMLVideoElement;
  source?: string;
  gif?: boolean;
  ready?: boolean;
};
type Slot = Candidate & { tile: Element; row: Element; id: string; position: number };
type Clip = { x: number; y: number; width: number; height: number };
type Inspection = { omitted: Omission } | { clip: Clip; paused: boolean };
type Capture = {
  index: number;
  readonly clip: Clip;
  preview: Preview;
  frames: Buffer[];
  gif?: boolean;
  paused?: boolean;
};

// Runs in Chromium. Keep DOM identity and signed sources in this closure;
// a re-render must not retarget a capture to a different post.
export function timelineMedia(list: Element, channelId: string) {
  const pane = list.closest('[role="group"]');
  const tiles: Slot[] = [];
  const excluded = '[class*="repliedMessage_"], [class*="embedFull_"], [class*="emoji_"], [class*="avatar_"]';
  let previous: Map<string, Slot[]> | undefined;
  let owners: Map<Element, Slot> | undefined;

  // Re-read labels and gallery order together, keeping the original bindings
  // so that a moved tile or a changed source cannot become a new attachment.
  function refresh() {
    if (!list.isConnected) throw Error('The conversation changed while reading.');
    previous = Map.groupBy(tiles, slot => slot.id);
    owners = new Map();
    for (const slot of tiles) {
      owners.set(slot.tile, slot);
      if (slot.media) owners.set(slot.media, slot);
      if (slot.placeholder) owners.set(slot.placeholder, slot);
    }
    tiles.length = 0;
    return list;
  }

  function discover(row: Element, id: string, area: Element | null) {
    const original = previous?.get(id);
    if (!area || (original && original[0].row !== row)) {
      if (original) tiles.push(...original);
      return;
    }
    const start = tiles.length;
    const seen = new Set<Element>();
    for (const media of area.querySelectorAll('img, video, [class*="loadingOverlay_"]')) {
      if (media.closest(excluded)) continue;
      const tile = media.closest('[class*="mosaicItem_"], [class*="imageWrapper_"], [class*="gifVideo_"], [class*="embedVideo_"]');
      if (!tile || seen.has(tile)) continue;
      if (media.matches('[class*="loadingOverlay_"]') && tile.querySelector('img, video')) continue;
      const prior = owners?.get(tile);
      if (prior && (prior.row !== row || prior.id !== id)) continue;
      const candidate = prior ?? resolve(tile);
      if (!candidate) continue;
      seen.add(tile);
      tiles.push(prior ?? { tile, row, id, position: seen.size, ...candidate });
    }
    if (!original) return;
    // A deleted tile leaves an omission at its position. A new wrapper in
    // that position is not proof that it is the same attachment.
    for (const slot of original) {
      if (seen.has(slot.tile)) continue;
      const index = start + slot.position - 1;
      if (tiles[index] && !owners?.has(tiles[index].tile)) tiles[index] = slot;
      else tiles.splice(index, 0, slot);
    }
    for (let i = start; i < tiles.length; i++) {
      tiles[i].position = i - start + 1;
    }
  }

  // Reserve the tile's position even if only its loading placeholder exists.
  // Re-resolve inside that same tile after Discord finishes painting.
  function resolve(tile: Element): Candidate | undefined {
    const elements = tile.querySelectorAll<HTMLImageElement | HTMLVideoElement>('img, video');
    // Discord keeps the loading overlay even after the image has mounted.
    if (!elements.length && tile.matches('[class*="imageWrapper_"]') && tile.querySelector('[class*="loadingOverlay_"]')) {
      return { pending: true };
    }
    let best: Candidate | undefined;
    for (const media of elements) {
      if (media.closest(excluded)) continue;
      const source = media.currentSrc || media.src;
      if (media.matches('[class*="imagePlaceholder_"]') || (!source && media instanceof HTMLImageElement)) {
        best ??= { pending: true, placeholder: media };
        continue;
      }
      if (!URL.canParse(source)) continue;
      const { origin, pathname } = new URL(source);
      if (origin !== 'https://cdn.discordapp.com' && origin !== 'https://media.discordapp.net') continue;
      const video = media instanceof HTMLVideoElement;
      const gif = /\.gif$/i.test(pathname) || !!tile.querySelector('[class*="gifTag_"], [aria-label="GIF"]') ||
        tile.matches('[class*="gifVideo_"]') || /^\/external\/.*\/tenor\.mp4$/i.test(pathname);
      if (video && !gif) continue;
      if (!pathname.startsWith('/attachments/') && !(gif && pathname.startsWith('/external/'))) continue;
      const ready = !media.closest('[hidden]') && (video ? media.readyState >= 2 : media.complete && media.naturalWidth > 0) &&
        media.checkVisibility({ visibilityProperty: true, opacityProperty: true });
      if (best?.ready && (!ready || !video)) continue;
      best = { media, source, gif, ready };
    }
    return best;
  }

  function bind() {
    return tiles.map((slot, index) => {
      const { tile, row, id, position } = slot;
      const candidate = row.querySelector(`#message-accessories-${id}`)?.contains(tile) ? resolve(tile) : undefined;
      const owner = candidate?.media && owners?.get(candidate.media);
      if ((owner && owner !== slot) || (!slot.pending && slot.source !== candidate?.source)) {
        // A later inspection run may cross this slot. Never revive a rejected binding.
        delete slot.media;
        return { id, position, unavailable: true };
      }
      tiles[index] = { tile, row, id, position, ...candidate };
      return { id, position, gif: candidate?.gif, unavailable: !candidate?.media };
    });
  }

  function concealed(el: Element) {
    return el.closest('[class*="spoilerHidden"], [class*="hiddenSpoiler"], [class*="obscured_"], [hidden]') ||
      !el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }

  // In single-photo mosaics Discord rounds the width up, then scales the
  // height proportionally. A portrait can overhang by more than one pixel
  // even though its entire cell is visible. Never extend the captured area.
  function roundedPortrait(el: Element, rect: DOMRect, width: number, height: number) {
    if (!(el instanceof HTMLImageElement) || !el.naturalWidth ||
        el.naturalHeight <= el.naturalWidth ||
        rect.width <= width || rect.width - width >= 1 || rect.height - height >= 2) return false;
    if (getComputedStyle(el).objectFit !== 'cover') return false;
    const cell = el.closest('[class*="oneByOneGridSingle_"] [class*="mosaicItem_"]')?.getBoundingClientRect();
    if (!cell || cell.left !== rect.left || cell.top !== rect.top ||
        cell.width !== width || cell.height !== height) return false;
    const ratio = el.naturalHeight / el.naturalWidth;
    return Math.abs(rect.height - rect.width * ratio) < 0.05 && Math.abs(height - width * ratio) < 1;
  }

  type Geometry = (Element | number | string | boolean | undefined)[];
  function visibleClip(el: Element, rect: DOMRect, geometry?: Geometry) {
    let { left, top, right, bottom } = rect;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(parent);
      if (parent !== pane && overflowX === 'visible' && overflowY === 'visible') continue;
      const view = parent.getBoundingClientRect();
      if (parent === pane || overflowX !== 'visible') {
        left = Math.max(left, view.left, 0);
        right = Math.min(right, view.right, innerWidth);
      }
      if (parent === pane || overflowY !== 'visible') {
        top = Math.max(top, view.top, 0);
        bottom = Math.min(bottom, view.bottom, innerHeight);
      }
      if (parent === pane) break;
    }
    // A mosaic can expand without moving its image or the enclosing row.
    geometry?.push(left, top, right, bottom);
    const w = right - left, h = bottom - top;
    if ((rect.width - w >= 1 || rect.height - h >= 1) &&
        (rect.left !== left || rect.top !== top || !roundedPortrait(el, rect, w, h))) return null;
    const x = Math.ceil(left), y = Math.ceil(top);
    const width = Math.floor(right) - x, height = Math.floor(bottom) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : null;
  }

  // A hover control on the edge is fine. A different conversation or a
  // dialog in any part of the clip is not, even if it ignores pointer events.
  function covered({ row, tile, source }: Slot, media: Element, rect: DOMRect) {
    const center = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!center || !tile.contains(center)) return true;
    if (center !== media && !center.matches('a[class*="originalLink_"]:empty') &&
        !(center instanceof HTMLImageElement && center.currentSrc === source)) return true;
    return overlaps(document, row, media, rect);
  }

  function overlaps(root: Document | ShadowRoot, row: Element, media: Element, rect: DOMRect): boolean {
    for (const other of root.querySelectorAll('li[id^="chat-messages-"], [role="article"], [role="dialog"], [role="alertdialog"], dialog[open]')) {
      if (other === row || (other.matches('[role="article"]') && row.contains(other) && other.contains(media))) continue;
      const r = other.getBoundingClientRect();
      if (r.width && r.height && r.left < rect.right && r.right > rect.left &&
          r.top < rect.bottom && r.bottom > rect.top &&
          other.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return true;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) {
      const shadow = (walker.currentNode as Element).shadowRoot;
      if (shadow && overlaps(shadow, row, media, rect)) return true;
    }
    return false;
  }

  function inspect(index: number): Inspection {
    const { media, row, tile, id, source } = tiles[index];
    if (!media?.isConnected || !list.contains(row) || !row.contains(tile) || !tile.contains(media) ||
        row.id !== `chat-messages-${channelId}-${id}` ||
        (media.currentSrc || media.src) !== source) return { omitted: 'unavailable' };
    if (concealed(media)) return { omitted: 'hidden' };
    if (media instanceof HTMLImageElement ? !media.complete || !media.naturalWidth : media.readyState < 2) {
      return { omitted: 'unavailable' };
    }
    const rect = media.getBoundingClientRect();
    const clip = visibleClip(media, rect);
    if (!clip) return { omitted: 'outside_view' };
    if (covered(tiles[index], media, rect)) return { omitted: 'hidden' };
    return { clip, paused: media instanceof HTMLVideoElement && media.paused };
  }
  // Discord retains faded highlights on previous hits in the same list.
  function activeFlash(target?: DOMRect) {
    for (const flash of list.querySelectorAll('[class*="flashOverlay_"]')) {
      if (concealed(flash)) continue;
      if (!target) return flash;
      const rect = flash.getBoundingClientRect();
      if (rect.x === target.x && rect.y === target.y &&
          rect.width === target.width && rect.height === target.height) return flash;
    }
  }

  function settling(around?: string) {
    if (around && activeFlash()) return true;
    // Discord temporarily intercepts hits on the whole pane after a scroll.
    // Keep the normal deadline and coverage check if the cover persists.
    if (pane?.querySelector('[class*="pointerCover_"]')?.checkVisibility({ visibilityProperty: true })) return true;
    let visible = 0;
    for (const { id, tile } of tiles) {
      if (around && id !== around) break;
      const candidate = resolve(tile);
      const media = candidate?.media;
      const target = media ?? tile;
      if (concealed(target) || !visibleClip(target, target.getBoundingClientRect())) continue;
      if (candidate?.pending || (media instanceof HTMLImageElement && !media.complete) ||
          (media instanceof HTMLVideoElement && media.readyState < 2) ||
          tile.querySelector('[class*="imagePlaceholder_"]')?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true;
      if (++visible === 3) break;
    }
    return false;
  }

  // A fully visible photo row can be cropped by its own tiles. Scrolling
  // cannot reveal those pixels. Neighbors of a text hit are different: only
  // the last row at the bottom proves that the Jump won't reveal them.
  function clippedGeometry(hit: string) {
    if (!pane?.isConnected || !pane.contains(list)) return;
    const photo = tiles[0]?.id === hit;
    let row: Element;
    if (photo) {
      row = tiles[0].row;
    } else {
      const rows = list.querySelectorAll('li[id^="chat-messages-"]');
      row = rows[rows.length - 1];
    }
    if (row?.id !== `chat-messages-${channelId}-${hit}`) return;
    if (!photo && (Math.abs(pane.scrollHeight - pane.clientHeight - pane.scrollTop) > 1 ||
        !row.querySelector<HTMLElement>(`#message-content-${hit}`)?.innerText.trim() ||
        row.querySelector(`#message-accessories-${hit} :is(img, video)`))) return;
    if (concealed(row)) return;

    const geometry: Geometry = [
      pane.scrollTop, pane.scrollHeight, pane.clientHeight, innerWidth, innerHeight
    ];
    function measure(el: Element) {
      const rect = el.getBoundingClientRect();
      geometry.push(el, rect.x, rect.y, rect.width, rect.height);
      return rect;
    }
    measure(pane);
    const target = measure(row);
    // Discord paints the highlight next to the row. Mere intersection
    // could be a different hit moving through the viewport.
    const flash = activeFlash(target);
    if (!flash || !visibleClip(row, target)) return;
    geometry.push(flash);

    for (const slot of tiles) {
      if ((photo && slot.row !== row) || !list.contains(slot.row) || !slot.row.contains(slot.tile) ||
          slot.row.id !== `chat-messages-${channelId}-${slot.id}`) return;
      const candidate = resolve(slot.tile);
      const el = candidate?.media ?? slot.tile;
      const rect = measure(el);
      if (!rect.width || !rect.height || visibleClip(el, rect, geometry)) return;
      if (photo && (!candidate?.ready || candidate.gif || candidate.source !== slot.source || concealed(el) ||
          rect.left < target.left || rect.right > target.right || rect.top < target.top || rect.bottom > target.bottom ||
          slot.tile.querySelector('[class*="imagePlaceholder_"]')?.checkVisibility({ opacityProperty: true }))) return;
      geometry.push(candidate?.source, candidate?.ready);
    }
    return geometry;
  }

  async function clippedJump(hit: string, timeout: number) {
    const deadline = performance.now() + timeout;
    const initial = clippedGeometry(hit);
    if (!initial) return;
    // A neighboring upload can mount without moving the hit or changing
    // any text or image labels. Invalidate the whole observation in that case.
    let changed = false;
    const observer = new MutationObserver(() => { changed = true; });
    observer.observe(list, { childList: true, subtree: true, attributeFilter: ['src', 'srcset', 'hidden'] });
    try {
      for (let i = 0; i < 2; i++) {
        const { promise, resolve } = Promise.withResolvers<boolean>();
        const frame = requestAnimationFrame(() => resolve(true));
        const timer = setTimeout(() => resolve(false), deadline - performance.now());
        const painted = await promise;
        clearTimeout(timer);
        cancelAnimationFrame(frame);
        const current = painted && !changed && clippedGeometry(hit);
        if (!current || current.some((value, index) => value !== initial[index])) return;
      }
    } finally {
      observer.disconnect();
    }
    // Bind and inspect in the same turn as the last geometry check. Never
    // carry permission to ignore the flash across a browser round trip.
    const omissions = [];
    for (const [index, { id, position }] of bind().entries()) {
      const check = inspect(index);
      if ('clip' in check) return;
      omissions.push({ id, position, omitted: check.omitted });
    }
    return omissions;
  }
  return {
    discover, refresh, bind, inspect, settling, clippedJump,
    get count() { return tiles.length; },
    get pending() { return tiles.some(slot => slot.pending); }
  };
}

function validateClip(clip: Clip, check: Inspection) {
  if ('omitted' in check) return check.omitted;
  const { x, y, width, height } = check.clip;
  if (clip.x !== x || clip.y !== y || clip.width !== width || clip.height !== height) return 'unavailable' as const;
  return check;
}

// CDP takes document coordinates, whereas the inspected clip is in viewport
// CSS pixels. Leave all coordinate conversions and font waits to Playwright.
async function fastPng(page: Page, clip: Clip, deadline: number) {
  const aligned = () => page.evaluate(({ x, y, width, height }) => {
    const view = visualViewport;
    return devicePixelRatio === 1 && view?.scale === 1 && view.pageLeft === 0 && view.pageTop === 0 &&
      view.offsetLeft === 0 && view.offsetTop === 0 && x >= 0 && y >= 0 &&
      x + width <= view.width && y + height <= view.height && document.fonts.status === 'loaded';
  }, clip);

  // Bound attach and detach as well as the command. On a stalled send the
  // inner race still releases the session; never start a late screenshot.
  const { promise: expired, resolve } = Promise.withResolvers<'timeout'>();
  const timer = setTimeout(() => resolve('timeout'), Math.ceil(deadline - performance.now()));
  async function capture(): Promise<Buffer | 'unavailable' | 'timeout' | undefined> {
    if (!await aligned()) return;
    if (performance.now() >= deadline) return 'timeout';
    const session = await page.context().newCDPSession(page);
    try {
      if (performance.now() >= deadline) return 'timeout';
      const shot = await Promise.race([expired, session.send('Page.captureScreenshot', {
        format: 'png', clip: { ...clip, scale: 1 }, captureBeyondViewport: false, optimizeForSpeed: true
      })]);
      if (shot === 'timeout') return shot;
      if (!await aligned()) return 'unavailable';
      const frame = Buffer.from(shot.data, 'base64');
      // Reject even a valid PNG if Chromium captured more than the approved rectangle.
      if (frame.length < 33 || frame.readUInt32BE(16) !== clip.width || frame.readUInt32BE(20) !== clip.height) {
        return 'unavailable';
      }
      return frame;
    } finally {
      await session.detach();
    }
  }
  try {
    return await Promise.race([capture(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function sample(page: Page, state: JSHandle<MediaState>, item: Capture, deadline: number):
  Promise<Omission | 'timeout' | undefined> {
  const { clip } = item;
  const bounds = () => state.evaluate((s, index) => s.inspect(index), item.index);
  // The eligibility scan just approved the first frame. Recheck the same
  // rectangle before each later frame and after every capture.
  if (item.frames.length) {
    const before = validateClip(clip, await bounds());
    if (typeof before === 'string') return before;
  }
  if (performance.now() >= deadline) return 'timeout';
  let frame;
  try {
    // Skip thumbnails and GIFs. Three 120k-pixel stills fit the 2 MiB
    // base64 budget even at four bytes per pixel plus modest PNG overhead.
    const pixels = clip.width * clip.height;
    if (!item.gif && pixels >= 128 * 128 && pixels <= 120_000 && Math.max(clip.width, clip.height) <= 1280 &&
        page.context().browser()?.browserType().name() === 'chromium') {
      frame = await fastPng(page, clip, deadline);
      if (typeof frame === 'string') return frame;
    }
    if (!frame) {
      const timeout = Math.ceil(deadline - performance.now());
      if (timeout <= 0) return 'timeout';
      frame = await page.screenshot({ clip, scale: 'css', caret: 'initial', timeout });
    }
  } catch (error) {
    if (typeof error === 'object' && error && 'name' in error && error.name === 'TimeoutError') return 'timeout';
    throw error;
  }
  const after = validateClip(clip, await bounds());
  if (typeof after === 'string') return after;
  item.paused = after.paused;
  item.frames.push(frame);
}

export async function readConversation(
  page: Page, list: Locator, channelId: string, options: ConversationOptions, reader: typeof readView,
  onSettled?: () => Promise<void>
) {
  const { around } = options;
  const state = await list.evaluateHandle(timelineMedia, channelId);
  let view;
  const selected: Capture[] = [];
  try {
    // Read labels and bind tile identities in one synchronous DOM snapshot.
    const scope = { ...options, channelId, mediaState: state };
    view = await list.evaluate(reader, scope);
    const { count, pending } = await state.evaluate(s => ({ count: s.count, pending: s.pending }));
    if (!count) {
      await onSettled?.();
      return { ...view, images: [] };
    }
    // Only the jump animation needs a longer wait; don't wait on nearby posts.
    const settleBy = performance.now() + (around ? 2500 : 400);
    if (around && !options.repeat) {
      // The target can already be present before Discord paints the jump.
      const paintBy = performance.now() + 100;
      const omissions = await state.evaluate((s, { hit, timeout }) => s.clippedJump(hit, timeout),
        { hit: around, timeout: settleBy - performance.now() });
      if (omissions) {
        await onSettled?.();
        const posts = new Map(view.messages.map(m => [m.id, m]));
        for (const { id, position, omitted } of omissions) (posts.get(id)!.previews ??= []).push({ position, omitted });
        return { ...view, images: [] };
      }
      const wait = paintBy - performance.now();
      if (wait > 0) await delay(wait);
    }
    let refresh = !!around || pending;
    while (performance.now() < settleBy && await state.evaluate((s, hit) => s.settling(hit), around)) {
      refresh = true;
      await delay(50);
    }
    await onSettled?.();
    if (refresh) {
      // Keep the same list. A new locator lookup can retarget the read or
      // run a dialog handler instead of letting inspect omit a covered tile.
      const root = await state.evaluateHandle(s => s.refresh());
      try {
        view = await root.evaluate(reader, scope);
      } finally {
        await root.dispose();
      }
    }
    const posts = new Map(view.messages.map(m => [m.id, m]));
    const items = await state.evaluate(s => s.bind());
    const start = performance.now();
    const deadline = start + 1000;
    function appendPreview(index: number) {
      const item = items[index];
      const preview: Preview = { position: item.position };
      (posts.get(item.id)!.previews ??= []).push(preview);
      return preview;
    }
    for (let index = 0; index < items.length; index++) {
      if (items[index].unavailable || selected.length === 3) {
        appendPreview(index).omitted = items[index].unavailable ? 'unavailable' : 'budget';
        continue;
      }
      // Stop at the first capture: later tiles can change while taking the screenshot.
      const { skipped, clip } = await state.evaluate((s, i) => {
        const skipped: Omission[] = [];
        for (; i < s.count; i++) {
          const check = s.inspect(i);
          if ('clip' in check) return { skipped, clip: check.clip };
          skipped.push(check.omitted);
        }
        return { skipped };
      }, index);
      for (const reason of skipped) appendPreview(index++).omitted = reason;
      if (!clip) break;
      const preview = appendPreview(index);
      const target: Capture = { index, clip, preview, gif: items[index].gif, frames: [] };
      const reason = await sample(page, state, target, deadline);
      if (reason) preview.omitted = reason === 'timeout' ? 'unavailable' : reason;
      else selected.push(target);
    }
    const playing = selected.filter(item => item.gif && !item.paused);
    sampling: for (let round = 1; playing.length && round <= 2; round++) {
      await delay(Math.max(0, start + 250 * round - performance.now()));
      for (const item of playing) {
        if (performance.now() >= deadline) break sampling;
        if (item.preview.omitted || item.paused) continue;
        const reason = await sample(page, state, item, deadline);
        if (reason === 'timeout') break sampling;
        if (reason) item.preview.omitted = reason;
      }
    }
  } finally {
    await state.dispose();
  }

  let remaining = 2 * 1024 * 1024;
  const images: ImageContent[] = [];
  for (const { preview, frames, gif } of selected) {
    if (preview.omitted) continue;
    const encoded = await encodePreview(frames, remaining);
    if (!encoded) {
      preview.omitted = 'budget';
      continue;
    }
    remaining -= encoded.block.data.length;
    preview.block_index = images.push(encoded.block);
    preview.frame_count = encoded.frameCount;
    preview.kind = !gif ? 'image' : encoded.frameCount === 1 ? 'gif_still' : 'gif_samples';
  }
  return { ...view, images };
}
