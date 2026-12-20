import type { JSHandle } from 'playwright-core';

type PageCode = (...args: never[]) => unknown;

// Playwright serializes the function, not its imports. Include only named local
// helpers here; selectors, user input and Discord data travel as call arguments.
export function pageFunction<F extends PageCode>(entry: F, ...helpers: PageCode[]): F {
  return new Function(`"use strict";
    ${helpers.join('\n')}
    return (${entry})(...arguments);
  `) as F;
}

// Discord can mount a control one paint before its contents. Recheck after
// one complete render cycle, even if the first callback fires this frame.
export function afterPaint() {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
  return promise;
}

// Playwright stops polling on a truthy predicate, including a Promise that
// later resolves to null. Preserve that result and release the remote handle.
export async function readWaitResult<T>(result: JSHandle<T>) {
  try {
    return await result.jsonValue();
  } finally {
    await result.dispose();
  }
}
