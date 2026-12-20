import type { JSHandle, Locator, Page } from 'playwright-core';
import { unobstructed, visibleDialogs } from './dialogs.ts';

export const guildTree = '[role="tree"][data-list-id="guildsnav"]';
export const guild = '[data-dnd-name] > div[role="treeitem"][data-list-item-id^="guildsnav___"][aria-selected]:not([aria-expanded])';
const folder = '[role="treeitem"][aria-owns^="folder-items-"][aria-expanded]';
const loading = '[aria-busy="true"], [aria-owns^="folder-items-"]:not([aria-expanded])';
const rail = { guildTree, guild, folder, loading };

async function readResult<T>(result: JSHandle<T>) {
  try {
    return (await result.jsonValue())!;
  } finally {
    await result.dispose();
  }
}

function readFolders({ guildTree, guild, folder, loading, target, opened, total, allowEmpty }: typeof rail & {
  target?: string; opened?: string[]; total: number; allowEmpty?: boolean;
}) {
  const trees = document.querySelectorAll(guildTree);
  if (trees.length !== 1) return;
  const tree = trees[0];
  const hit = target && tree.querySelector(target);
  if (hit) return { found: true as const, group: hit.closest('[id^="folder-items-"]')?.id, closed: [], total: 0 };
  if (tree.ariaBusy === 'true' || tree.querySelector(loading)) return;
  const folders = tree.querySelectorAll(folder);
  if (folders.length < total) return;
  if (!folders.length) {
    for (const item of tree.querySelectorAll<HTMLElement>(guild)) {
      if (/^guildsnav___\d+$/.test(item.dataset.listItemId!)) {
        return { found: false as const, closed: [], total: 0, empty: false };
      }
    }
    if (allowEmpty && tree.querySelector(`${guild}[data-list-item-id="guildsnav___home"]`)) {
      return { found: false as const, closed: [], total: 0, empty: true };
    }
    return;
  }
  const closed: string[] = [];
  let pending = false;
  for (const toggle of folders) {
    const group = toggle.getAttribute('aria-owns')!;
    if (toggle.ariaExpanded === 'false' && !opened?.includes(group)) closed.push(group);
    else if (target && (toggle.ariaExpanded !== 'true' || !tree.querySelector(`[id="${CSS.escape(group)}"] ${guild}`))) pending = true;
  }
  if (closed.length || !pending) return { found: false as const, closed, total: folders.length, empty: false };
}

async function closedFolders(page: Page, total: number, search?: Expansion) {
  const input = { ...rail, target: search?.target, opened: search?.opened, total };
  try {
    return await readResult(await page.waitForFunction(readFolders, input, { signal: search?.signal }));
  } catch (error) {
    // Home mounts first and has no separate empty-account marker. Give guilds
    // the normal view deadline, then accept only a still-idle Home-only rail.
    if (total || !(error instanceof Error && error.name === 'TimeoutError')) throw error;
    search?.signal?.throwIfAborted();
    const state = await page.evaluate(readFolders, { ...input, allowEmpty: true });
    if (!state?.empty) throw error;
    return state;
  }
}

type Expansion = { target?: string; signal?: AbortSignal; opened: string[] };

async function setExpanded(page: Page, groups: string[], expanded: boolean, search?: Expansion) {
  const signal = search?.signal;
  let start = 0;
  let retried = -1;
  while (start < groups.length) {
    signal?.throwIfAborted();
    const batch = await page.evaluate(async ({ guildTree, folder, groups, start, expanded, target }) => {
      let next = start;
      const clicked: string[] = [];
      let pending = false;
      let blocked = false;
      for (; next < groups.length; next++) {
        // Even unrelated controls can be replaced by the previous click.
        const tree = document.querySelector(guildTree);
        if (target && tree?.querySelector(target)) return { next: groups.length, clicked, pending, blocked };
        const toggle = tree?.querySelector<HTMLElement>(`${folder}[aria-owns="${CSS.escape(groups[next])}"]`);
        if (!toggle) break;
        if (toggle.ariaExpanded === String(expanded)) continue;
        if (toggle.closest(':disabled,[aria-disabled="true"],[inert]') ||
            [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open]')]
              .some(dialog => {
                const rect = dialog.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0 && dialog.checkVisibility({ visibilityProperty: true });
              })) {
          blocked = true;
          break;
        }
        toggle.click();
        clicked.push(groups[next]);
        // Only discovery can stop at the first hit. Let React batch the
        // entire render for enumeration and restoration.
        if (target) {
          await Promise.resolve();
          if (!toggle.isConnected || toggle.ariaExpanded !== String(expanded)) pending = true;
        }
      }
      return { next, clicked, pending, blocked };
    }, { guildTree, folder, groups, start, expanded, target: search?.target });
    search?.opened.push(...batch.clicked);
    if (batch.pending) {
      // Finish pending toggles before reversing them, even on cancellation.
      const ready = await page.waitForFunction(({ guildTree, folder, clicked, expanded }) =>
        clicked.every(group => document.querySelector(
          `${guildTree} ${folder}[aria-owns="${CSS.escape(group)}"][aria-expanded="${expanded}"]`)),
      { guildTree, folder, clicked: batch.clicked, expanded });
      await ready.dispose();
    }
    start = batch.next;
    if (start === groups.length) return;
    if (retried === start) throw Error('Discord did not make the server folder available.');
    retried = start;
    const toggle = page.locator(`${guildTree} ${folder}[aria-owns="${groups[start]}"]`);
    if (batch.blocked) {
      // Let Playwright run the dialog handler without replaying a toggle.
      await toggle.click({ trial: true, signal });
      await page.locator(visibleDialogs).first().waitFor({ state: 'hidden', signal });
    } else {
      const next = search ? toggle.or(page.locator(`${guildTree} ${search.target}`)).first() : toggle;
      await next.waitFor({ state: 'attached', signal });
    }
  }
}

export async function discover(
  page: Page, serverId: string, signal: AbortSignal, hint?: string, select?: (item: Locator) => Promise<void>,
) {
  const selector = `${guild}[data-list-item-id="guildsnav___${serverId}"]`;
  const target = page.locator(guildTree).locator(selector);
  const opened: string[] = [];
  const search = { target: selector, signal, opened };
  let total = 0;
  let keep: string | undefined;
  try {
    // A render can add more closed folders while earlier ones expand.
    for (;;) {
      const hit = await closedFolders(page, total, search);
      signal.throwIfAborted();
      if (hit.found) {
        // A cancelled selection must not leave a newly exposed target open.
        if (select) await select(target);
        keep = hit.group;
        return target;
      }
      if (!hit.closed.length) throw new Error(`Server ${serverId} is not in the joined server list.`);
      // Try the hint once. Its old contents may never mount, so don't wait for them.
      const index = hint ? hit.closed.indexOf(hint) : -1;
      if (index > 0) hit.closed.unshift(...hit.closed.splice(index, 1));
      hint = undefined;
      total = hit.total;
      await setExpanded(page, hit.closed, true, search);
    }
  } finally {
    await setExpanded(page, opened.filter(group => group !== keep), false);
  }
}

export type RailServer = { id: string; name: string; group?: string };

// Readiness and extraction must see the same render. An expanded toggle
// can precede its contents, and Home can precede every numeric guild.
function readRail({ guildTree, guild, folder, loading, expected }: typeof rail & { expected?: { opened: string[]; total: number } }) {
  const trees = document.querySelectorAll(guildTree);
  if (trees.length !== 1) return;
  const tree = trees[0];
  if (!expected && (location.origin !== 'https://discord.com' || !location.pathname.startsWith('/channels/') ||
      !tree.querySelector('[role="treeitem"]')?.checkVisibility({ visibilityProperty: true }) || !unobstructed())) return;

  if (tree.ariaBusy === 'true' || tree.querySelector(loading)) return;
  const mounted = new Map<string, boolean>();
  const more: string[] = [];
  for (const toggle of tree.querySelectorAll(folder)) {
    const group = toggle.getAttribute('aria-owns')!;
    if (mounted.has(group)) return;
    if (toggle.ariaExpanded !== 'true') {
      if (!expected || toggle.ariaExpanded !== 'false' || expected.opened.includes(group)) return;
      more.push(group);
    }
    mounted.set(group, false);
  }
  if (expected && (mounted.size < expected.total || expected.opened.some(group => !mounted.has(group)))) return;
  if (more.length) return { more };

  const servers: RailServer[] = [];
  const ids = new Set<string>();
  for (const item of tree.querySelectorAll<HTMLElement>(guild)) {
    const id = /^guildsnav___(\d+)$/.exec(item.dataset.listItemId!)?.[1];
    if (!id) continue;
    if (ids.has(id)) return;
    ids.add(id);
    const name = item.parentElement?.dataset.dndName;
    if (!name) {
      if (!expected) return;
      throw new Error(`Missing sidebar name for server ${id}.`);
    }
    const group = item.closest('[id^="folder-items-"]')?.id;
    if (group) {
      if (!mounted.has(group)) return;
      mounted.set(group, true);
    }
    servers.push(group ? { id, name, group } : { id, name });
  }
  for (const ready of mounted.values()) if (!ready) return;
  if (servers.length) return servers;
}

// Playwright serializes only the evaluated function, not its imports.
const evaluateRail = new Function('input', `"use strict";
  ${unobstructed}
  return (${readRail})(input);
`) as typeof readRail;

export async function expandedServers(page: Page) {
  const result = await page.evaluate(evaluateRail, rail);
  if (Array.isArray(result)) return result;
}

export async function enumerateServers(page: Page) {
  const { closed, total, empty } = await closedFolders(page, 0);
  if (empty) return [];
  const opened: string[] = [];
  try {
    let groups = closed;
    for (;;) {
      await setExpanded(page, groups, true, { opened });
      const result = await page.waitForFunction(evaluateRail, { ...rail, expected: { opened, total } });
      const next = await readResult(result);
      if (Array.isArray(next)) return next;
      groups = next.more;
    }
  } finally {
    await setExpanded(page, opened, false);
  }
}
