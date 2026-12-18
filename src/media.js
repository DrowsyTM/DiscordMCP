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

  // CSS transparency says nothing about the canvas bitmap. Check native
  // alpha in the overlapping region without changing the page's context.
  function canvasCovers(canvas, box, rect) {
    if (!canvas.width || !canvas.height) return false;
    const sx = canvas.width / box.width, sy = canvas.height / box.height;
    const left = Math.max(0, Math.floor((rect.left - box.left) * sx));
    const top = Math.max(0, Math.floor((rect.top - box.top) * sy));
    const width = Math.min(canvas.width, Math.ceil((rect.right - box.left) * sx)) - left;
    const height = Math.min(canvas.height, Math.ceil((rect.bottom - box.top) * sy)) - top;
    if (width * height > 4_194_304 || getComputedStyle(canvas).transform !== 'none') return true;
    const ctx = new OffscreenCanvas(width, height).getContext('2d');
    ctx.drawImage(canvas, -left, -top);
    try {
      const { data } = ctx.getImageData(0, 0, width, height);
      for (let i = 3; i < data.length; i += 4) if (data[i]) return true;
      return false;
    } catch (error) {
      if (error.name === 'SecurityError') return true;
      throw error;
    }
  }

  // Discord places a transparent original-link anchor over each upload.
  // Chromium considers that occlusion. Accept only that empty anchor or
  // an identical displayed copy, never a generic overlay.
  function coveredByOwnTile({ media, tile, source }, rect) {
    const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!tile.contains(top) || top === media) return false;
    const style = getComputedStyle(top);
    const link = top.matches('a[class*="originalLink_"]:empty') &&
      style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none';
    if (!link && !(top instanceof HTMLImageElement && top.currentSrc === source)) return false;
    const box = top.getBoundingClientRect();
    if (['x', 'y', 'width', 'height'].some(k => Math.abs(box[k] - rect[k]) > 1)) return false;
    for (let node = media; node; node = node.parentElement) {
      const css = getComputedStyle(node);
      if (css.filter !== 'none' || css.opacity !== '1') return false;
      for (const sibling of node.parentElement?.children ?? []) {
        if (sibling !== node && sibling !== top && overlaps(sibling)) return false;
      }
    }
    return true;

    function overlaps(el) {
      const r = el.getBoundingClientRect();
      const intersects = r.width && r.height && r.left < rect.right && r.right > rect.left &&
        r.top < rect.bottom && r.bottom > rect.top;
      if (intersects && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
        // Full-window background and transparent layer roots can contain
        // positioned children. Check descendants even for zero-size parents.
        const css = getComputedStyle(el);
        const background = el.matches('div[class*="bg_"]') && document.elementsFromPoint(rect.x + rect.width / 2,
          rect.y + rect.height / 2).indexOf(el) > 0;
        const layer = css.pointerEvents === 'none' && css.backgroundColor === 'rgba(0, 0, 0, 0)' &&
          css.backgroundImage === 'none' && el.matches('div[class*="layerContainer_"], canvas[class*="canvas_"]');
        if (!background && !layer) return true;
        if (el instanceof HTMLCanvasElement && canvasCovers(el, r, rect)) return true;
      }
      for (const child of el.children) if (overlaps(child)) return true;
      return false;
    }
  }

  async function inspect(index, timeout) {
    const { media, row, id, source } = tiles[index];
    if (!media.isConnected || !row.contains(media) || row.id !== `chat-messages-${channelId}-${id}` ||
        (media.currentSrc || media.src) !== source) return { omitted: 'unavailable' };
    if (media.closest('[class*="spoilerHidden"], [class*="hiddenSpoiler"], [class*="obscured_"], [hidden]') ||
        !media.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return { omitted: 'hidden' };
    if (media instanceof HTMLImageElement ? !media.complete || !media.naturalWidth : media.readyState < 2) {
      return { omitted: 'unavailable' };
    }
    const view = pane.getBoundingClientRect();
    const rect = media.getBoundingClientRect();
    if (rect.left < view.left || rect.right > view.right || rect.top < view.top || rect.bottom > view.bottom) {
      return { omitted: 'outside_view' };
    }
    // Unlike a centre hit test, Chromium also checks partial occlusion and filters.
    const entry = await new Promise(resolve => {
      const observer = new IntersectionObserver(([record]) => {
        observer.disconnect();
        clearTimeout(timer);
        resolve(record);
      }, { trackVisibility: true, delay: 100, threshold: 1 });
      const timer = setTimeout(() => {
        observer.disconnect();
        resolve(null);
      }, timeout);
      observer.observe(media);
    });
    if (!entry) return { omitted: 'timeout' };
    if (!media.isConnected || (media.currentSrc || media.src) !== source) return { omitted: 'unavailable' };
    // Chromium rounds fractional CSS pixels when a search pane narrows chat.
    const visible = entry.intersectionRect;
    if (visible.width < rect.width - 1 || visible.height < rect.height - 1) return { omitted: 'outside_view' };
    if (!entry.isVisible && !coveredByOwnTile(tiles[index], rect)) return { omitted: 'hidden' };
    const x = Math.ceil(Math.max(rect.left, visible.left)), y = Math.ceil(Math.max(rect.top, visible.top));
    const width = Math.floor(Math.min(rect.right, visible.right)) - x;
    const height = Math.floor(Math.min(rect.bottom, visible.bottom)) - y;
    if (width < 1 || height < 1) return { omitted: 'unavailable' };
    return { clip: { x, y, width, height }, paused: media instanceof HTMLVideoElement && media.paused };
  }
  function settling() {
    // The jump highlight can be a sibling of the row, not a child.
    if (list.querySelector('[class*="flashOverlay_"]')?.checkVisibility({ opacityProperty: true })) return true;
    return tiles.some(({ tile }) => {
      const candidate = resolve(tile);
      const media = candidate?.media;
      return candidate?.pending ||
        tile.querySelector('[class*="imagePlaceholder_"]')?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
        (media instanceof HTMLImageElement && !media.complete) ||
        (media instanceof HTMLVideoElement && media.readyState < 2);
    });
  }
  return { discover, bind, inspect, settling, get count() { return tiles.length; } };
}

async function sample(page, state, item, deadline) {
  const remaining = () => Math.ceil(deadline - performance.now());
  async function bounds() {
    const timeout = remaining();
    const unavailable = { omitted: 'timeout' };
    if (timeout <= 0) return unavailable;
    // Background tabs can throttle browser-side timers too.
    let timer;
    try {
      return await Promise.race([
        state.evaluate((s, args) => s.inspect(args.index, args.timeout), { index: item.index, timeout }),
        new Promise(resolve => { timer = setTimeout(resolve, timeout, unavailable); })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const { clip, omitted } = await bounds();
  if (omitted) return omitted;
  if (item.clip && Object.keys(clip).some(key => clip[key] !== item.clip[key])) return 'unavailable';
  item.clip = clip;
  const timeout = remaining();
  if (timeout <= 0) return 'timeout';
  let frame;
  try {
    frame = await page.screenshot({ clip, scale: 'css', timeout });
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
    // Let Discord finish its jump highlight and placeholder fade before
    // measuring the first frame. Never dismiss or hide an overlay ourselves.
    const settleBy = performance.now() + (around ? 2500 : 400);
    // The target can already be present before Discord paints the jump.
    if (around) await delay(100);
    while (performance.now() < settleBy && await state.evaluate(s => s.settling())) {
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
