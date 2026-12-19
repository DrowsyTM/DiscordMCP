import type { Page } from 'playwright-core';

export const visibleDialogs = '[role="dialog"]:visible, [role="alertdialog"]:visible, dialog[open]:visible';

// Runs inside snapshots. Delegate ambiguous views to Playwright, whose
// selectors also see dialogs in open shadow roots.
export function unobstructed() {
  if (document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open], form input[type="password"]')) return false;
  const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  while (walker.nextNode()) if ((walker.currentNode as Element).shadowRoot) return false;
  return true;
}

// Classify and activate the same element in one pass. A re-render must not
// retarget an earlier Close decision to the next dialog in a stack.
function inspectDialogs(dialogs: HTMLElement[]) {
  const dialog = dialogs.at(-1);
  if (!dialog) return null;
  const labelledBy = dialog.getAttribute('aria-labelledby')?.split(/\s+/)
    .map(id => document.getElementById(id)?.innerText).join(' ');
  const heading = dialog.querySelector<HTMLElement>('h1,h2,h3,[role="heading"]')?.innerText;
  const title = (heading || labelledBy || dialog.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  const blocked = { dismissed: false, title: title.slice(0, 80) } as const;
  if (location.origin !== 'https://discord.com' || dialogs.length !== 1 ||
      dialog.matches('[role="alertdialog"]') || dialog.querySelector('input,textarea,select,iframe,[contenteditable="true"]')) return blocked;

  const buttons = [...dialog.querySelectorAll<HTMLElement>('button,[role="button"]')]
    .filter(el => el.checkVisibility({ visibilityProperty: true }) && !el.matches(':disabled,[aria-disabled="true"]'));
  const label = (el: HTMLElement) => (el.getAttribute('aria-label') || el.innerText || el.title).trim();
  const offer = /\b(?:try|get|unlock|discover|claim|upgrade to|subscribe to) (?:discord )?nitro\b|\bnitro\b.*\b(?:free|trial|offer|perks)\b/i;
  const decision = /\b(?:confirm|checkout|purchase|payment|billing|receipt|renew|cancel|verify|verification|delete|password|sign in)\b/i;
  const controls = buttons.map(label).join(' ');
  if (decision.test(`${title} ${controls}`) ||
      !(offer.test(title) || buttons.some(el => offer.test(label(el))) ||
        (/\bnitro\b/i.test(dialog.innerText) && /\b(?:try for free|start free trial)\b/i.test(controls)))) return blocked;

  const close = buttons.find(el => /^(?:close|dismiss|no thanks|not now|maybe later)$/i.test(label(el)) &&
    !el.closest('a,form,[role="article"]'));
  if (!close) return blocked;
  close.click();
  return { dismissed: true } as const;
}

export async function checkDialogs(page: Page, signal?: AbortSignal) {
  const dialogs = page.locator(visibleDialogs);
  const state = await dialogs.evaluateAll(inspectDialogs);
  if (state?.dismissed) await dialogs.first().waitFor({ state: 'hidden', signal });
  else if (state) throw blocker(state.title);
}

export async function withDialogs<T>(page: Page, action: () => Promise<T>) {
  const dialogs = page.locator(visibleDialogs);
  const first = dialogs.first();
  const inspect = () => dialogs.evaluateAll(inspectDialogs);
  await checkDialogs(page);

  // Playwright rechecks the overlay before clicks, including one that was
  // intercepted after the action started. Never replay a whole tool call.
  await page.addLocatorHandler(first, inspect);
  try {
    return await action();
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError' && !page.isClosed()) {
      const current = await inspect();
      if (current && !current.dismissed) throw blocker(current.title);
    }
    throw error;
  } finally {
    if (!page.isClosed()) await page.removeLocatorHandler(first);
  }
}

function blocker(title: string) {
  return Error(`Discord is showing ${title ? `“${title}”` : 'an unidentified dialog'}. Review it in the dedicated window (restart with --headed if needed), then retry.`);
}
