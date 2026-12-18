import { setTimeout as delay } from 'node:timers/promises';
import { encodePreview } from './encode.js';

// Runs in Chromium. Keep DOM identity and signed sources in this closure;
// a re-render must not retarget a capture to a different post.
function timelineMedia(list, channelId) {
  const pane = list.closest('[role="group"]');
  const tiles = [];
  function discover(row, id, area) {
    if (!area) return;
    const seen = new Set();
    for (const media of area.querySelectorAll('img, video')) {
      if (media.closest('[class*="repliedMessage_"], [class*="embedFull_"], [class*="emoji_"], [class*="avatar_"]')) continue;
      const tile = media.closest('[class*="mosaicItem_"], [class*="imageWrapper_"], [class*="gifVideo_"], [class*="embedVideo_"]');
      if (!tile || seen.has(tile)) continue;
      const candidate = resolve(tile);
      if (!candidate) continue;
      seen.add(tile);
      tiles.push({ tile, row, id, position: seen.size, ...candidate });
    }
  }

  // Reserve the tile's position even if only its loading placeholder exists.
  // Re-resolve inside that same tile after Discord finishes painting.
  function resolve(tile) {
    let best;
    for (const media of tile.querySelectorAll('img, video')) {
      if (media.closest('[class*="repliedMessage_"], [class*="embedFull_"], [class*="emoji_"], [class*="avatar_"]')) continue;
      const source = media.currentSrc || media.src;
      if (media.matches('[class*="imagePlaceholder_"]') || (!source && media instanceof HTMLImageElement)) {
        best ??= { pending: true };
        continue;
      }
      if (!URL.canParse(source)) continue;
      const url = new URL(source);
      if (!['https://cdn.discordapp.com', 'https://media.discordapp.net'].includes(url.origin)) continue;
      const video = media instanceof HTMLVideoElement;
      const gif = /\.gif$/i.test(url.pathname) || !!tile.querySelector('[class*="gifTag_"], [aria-label="GIF"]') ||
        tile.matches('[class*="gifVideo_"]') || /^\/external\/.*\/tenor\.mp4$/i.test(url.pathname);
      if (video && !gif) continue;
      if (!url.pathname.startsWith('/attachments/') && !(gif && url.pathname.startsWith('/external/'))) continue;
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
      const candidate = row.contains(tile) && resolve(tile);
      if (!slot.pending && slot.source !== candidate?.source) return { id, position, unavailable: true };
      tiles[index] = { tile, row, id, position, ...candidate };
      return { id, position, gif: candidate?.gif, unavailable: !candidate?.media };
    });
  }

  function concealed(el) {
    return el.closest('[class*="spoilerHidden"], [class*="hiddenSpoiler"], [class*="obscured_"], [hidden]') ||
      !el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }

  function visibleClip(el, rect) {
    let { left, top, right, bottom } = rect;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(parent);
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
    // Discord rounds mosaic cells independently of the image inside them.
    if (rect.width - (right - left) >= 1 || rect.height - (bottom - top) >= 1) return null;
    const x = Math.ceil(left), y = Math.ceil(top);
    const width = Math.floor(right) - x, height = Math.floor(bottom) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : null;
  }

  // A hover control on the edge is fine. A different conversation or a
  // dialog in any part of the clip is not, even if it ignores pointer events.
  function covered({ row, tile, media, source }, rect) {
    const center = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!tile.contains(center)) return true;
    if (center !== media && !center.matches('a[class*="originalLink_"]:empty') &&
        !(center instanceof HTMLImageElement && center.currentSrc === source)) return true;
    for (const other of document.querySelectorAll('[role="article"], [role="dialog"], [role="alertdialog"], dialog[open]')) {
      if (row.contains(other) && other.contains(media)) continue;
      const r = other.getBoundingClientRect();
      if (r.width && r.height && r.left < rect.right && r.right > rect.left &&
          r.top < rect.bottom && r.bottom > rect.top &&
          other.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return true;
    }
    return false;
  }

  function inspect(index) {
    const { media, row, id, source } = tiles[index];
    if (!media.isConnected || !row.contains(media) || row.id !== `chat-messages-${channelId}-${id}` ||
        (media.currentSrc || media.src) !== source) return { omitted: 'unavailable' };
    if (concealed(media)) return { omitted: 'hidden' };
    if (media instanceof HTMLImageElement ? !media.complete || !media.naturalWidth : media.readyState < 2) {
      return { omitted: 'unavailable' };
    }
    const rect = media.getBoundingClientRect();
    const clip = visibleClip(media, rect);
    if (!clip) return { omitted: 'outside_view' };
    if (covered(tiles[index], rect)) return { omitted: 'hidden' };
    return { clip, paused: media instanceof HTMLVideoElement && media.paused };
  }
  function settling(around) {
    if (around && list.querySelector('[class*="flashOverlay_"]')?.checkVisibility({ opacityProperty: true })) return true;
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
  return { discover, bind, inspect, settling, get count() { return tiles.length; } };
}

async function sample(page, state, item, deadline) {
  const bounds = () => state.evaluate((s, index) => s.inspect(index), item.index);
  const { clip, omitted } = await bounds();
  if (omitted) return omitted;
  if (item.clip && Object.keys(clip).some(key => clip[key] !== item.clip[key])) return 'unavailable';
  item.clip = clip;
  const timeout = Math.ceil(deadline - performance.now());
  if (timeout <= 0) return 'timeout';
  let frame;
  try {
    frame = await page.screenshot({ clip, scale: 'css', caret: 'initial', timeout });
  } catch (error) {
    if (error.name === 'TimeoutError') return 'timeout';
    throw error;
  }
  const after = await bounds();
  if (after.omitted) return after.omitted;
  if (Object.keys(clip).some(key => clip[key] !== after.clip[key])) return 'unavailable';
  item.paused = after.paused;
  item.frames.push(frame);
}

export async function readConversation(page, list, channelId, options, readMessages) {
  const { around } = options;
  const state = await list.evaluateHandle(timelineMedia, channelId);
  let messages;
  const selected = [];
  try {
    // Read labels and bind tile identities in one synchronous DOM snapshot.
    messages = await list.evaluate(readMessages, { ...options, channelId, mediaState: state });
    if (!await state.evaluate(s => s.count)) return { messages, images: [] };
    const posts = new Map(messages.map(m => [m.id, m]));
    // Only the jump animation needs a longer wait; don't wait on nearby posts.
    const settleBy = performance.now() + (around ? 2500 : 400);
    // The target can already be present before Discord paints the jump.
    if (around) await delay(100);
    while (performance.now() < settleBy && await state.evaluate((s, hit) => s.settling(hit), around)) {
      await delay(50);
    }
    const items = await state.evaluate(s => s.bind());
    const start = performance.now();
    for (const [index, item] of items.entries()) {
      const preview = { position: item.position };
      (posts.get(item.id).previews ??= []).push(preview);
      if (item.unavailable) {
        preview.omitted = 'unavailable';
        continue;
      }
      if (selected.length === 3) {
        preview.omitted = 'budget';
        continue;
      }
      const target = { ...item, index, preview, frames: [] };
      const reason = await sample(page, state, target, start + 1000);
      if (reason) preview.omitted = reason === 'timeout' ? 'unavailable' : reason;
      else selected.push(target);
    }
    const playing = selected.filter(item => item.gif && !item.paused);
    sampling: for (let round = 1; playing.length && round <= 2; round++) {
      await delay(Math.max(0, start + 250 * round - performance.now()));
      for (const item of playing) {
        if (performance.now() - start >= 1000) break sampling;
        if (item.preview.omitted || item.paused) continue;
        const reason = await sample(page, state, item, start + 1000);
        if (reason === 'timeout') break sampling;
        if (reason) item.preview.omitted = reason;
      }
    }
  } finally {
    await state.dispose();
  }

  let remaining = 2 * 1024 * 1024;
  const images = [];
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
  return { messages, images };
}
