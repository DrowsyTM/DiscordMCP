import type { Page } from 'playwright-core';

export const guildTree = '[role="tree"][data-list-id="guildsnav"]';
export const guild = '[data-dnd-name] > div[role="treeitem"][data-list-item-id^="guildsnav___"][aria-selected]:not([aria-expanded])';
export const folder = '[role="treeitem"][aria-owns^="folder-items-"][aria-expanded]';

async function setExpanded(page: Page, groups: string[], expanded: boolean) {
  if (!groups.length) return;
  const missing = await page.evaluate(({ guildTree, folder, groups, expanded }) => {
    const missing = [];
    for (const group of groups) {
      // Each click can replace the whole rail, including the remaining controls.
      const toggle = document.querySelector<HTMLElement>(`${guildTree} ${folder}[aria-owns="${CSS.escape(group)}"]`);
      if (!toggle) missing.push(group);
      else if (toggle.getAttribute('aria-expanded') !== String(expanded)) toggle.click();
    }
    return missing;
  }, { guildTree, folder, groups, expanded });
  // A temporarily unmounted control needs Playwright's attachment wait.
  for (const group of missing) {
    await page.locator(`${guildTree} ${folder}[aria-owns="${group}"]`).evaluate((toggle: HTMLElement, expanded) => {
      if (toggle.getAttribute('aria-expanded') !== String(expanded)) toggle.click();
    }, expanded);
  }
}

export async function enumerateServers(page: Page) {
  const tree = page.locator(guildTree);
  await tree.locator(`${guild}, ${folder}`).first().waitFor({ state: 'attached' });
  const closed = await tree.locator(`${folder}[aria-expanded="false"]`).evaluateAll(items =>
    items.map(item => item.getAttribute('aria-owns')!));
  try {
    await setExpanded(page, closed, true);
    // Check readiness and collect in the same render, in rail order.
    const result = await page.waitForFunction(({ guildTree, guild, closed }) => {
      const tree = document.querySelector(guildTree);
      if (!tree || closed.some(group => !tree.querySelector(`[id="${CSS.escape(group)}"] ${guild}`))) return;
      const servers = [];
      for (const item of tree.querySelectorAll<HTMLElement>(guild)) {
        const id = /^guildsnav___(\d+)$/.exec(item.dataset.listItemId!)?.[1];
        if (!id) continue;
        const name = item.parentElement?.dataset.dndName;
        if (!name) throw new Error(`Missing sidebar name for server ${id}.`);
        const group = item.closest('[id^="folder-items-"]')?.id;
        servers.push(group ? { id, name, group } : { id, name });
      }
      return servers;
    }, { guildTree, guild, closed });
    try {
      return (await result.jsonValue())!;
    } finally {
      await result.dispose();
    }
  } finally {
    await setExpanded(page, closed, false);
  }
}
