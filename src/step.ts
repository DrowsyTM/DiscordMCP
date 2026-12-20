import type { ScrollArgs } from './tools.ts';

// These readers run inside the page. They describe only the loaded pane;
// being at its edge does not prove that Discord has loaded the latest post.
export function scrollDirections(list: Element) {
  const pane = list.closest('[role="group"]')!;
  return { older: pane.scrollTop > 0, newer: pane.scrollTop < pane.scrollHeight - pane.clientHeight - 1 };
}

export async function moveTimeline(list: Element, { server_id, channel_id, direction }: ScrollArgs) {
  const pane = list.closest('[role="group"]');
  const row = `li[id^="chat-messages-${channel_id}-"]`;
  if (location.origin !== 'https://discord.com' ||
      !document.querySelector(`[data-list-item-id="guildsnav___${server_id}"][aria-selected="true"]`) ||
      !document.querySelector(`nav a[aria-current="page"][href="/channels/${server_id}/${channel_id}"]`) ||
      !pane?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
      !list.querySelector(row) || list.querySelector(`li[id^="chat-messages-"]:not(${row})`)) return 'blocked';

  const older = direction === 'older';
  const top = pane.scrollTop;
  if (older ? top <= 0 : top >= pane.scrollHeight - pane.clientHeight - 1) return 'boundary';
  const rect = pane.getBoundingClientRect();
  if (!['auto', 'scroll'].includes(getComputedStyle(pane).overflowY) ||
      !pane.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return 'blocked';

  // Prepending history can increase scrollTop even when moving up. Track a
  // visible row relative to the pane, unless virtualization replaces it.
  const anchor = [...list.querySelectorAll(row)].find(el => {
    const box = el.getBoundingClientRect();
    return box.height && box.bottom > rect.top && box.top < rect.bottom;
  });
  const offset = (el: Element) => el.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  const before = anchor && offset(anchor);
  pane.scrollBy({ top: Math.round(rect.height * (older ? -0.8 : 0.8)), behavior: 'instant' });

  let quiet = 0;
  let position = pane.scrollTop;
  let size = pane.scrollHeight;
  const changes = new MutationObserver(() => { quiet = 0; });
  changes.observe(list, { subtree: true, childList: true, characterData: true });
  const { promise, resolve } = Promise.withResolvers<'moved' | 'unsettled'>();
  const observe = () => {
    if (!list.isConnected || !pane.contains(list)) return resolve('unsettled');
    if (position !== pane.scrollTop || size !== pane.scrollHeight) {
      quiet = 0;
      position = pane.scrollTop;
      size = pane.scrollHeight;
    }
    if (++quiet >= 3) {
      const current = anchor?.isConnected ? anchor : anchor && list.querySelector(`#${CSS.escape(anchor.id)}`);
      const delta = before !== undefined && current ? before - offset(current) : position - top;
      if (older ? delta < 0 : delta > 0) return resolve('moved');
    }
    frame = requestAnimationFrame(observe);
  };
  let frame = requestAnimationFrame(observe);
  const timer = setTimeout(() => resolve('unsettled'), 800);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    changes.disconnect();
  }
}
