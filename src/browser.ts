import { ChildProcess, execFile } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdir, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { tryLock } from 'fs-native-extensions';
import type { BrowserContext, Page } from 'patchright-core';

export const viewTimeout = 8_000;

type BrowserLease = { context: BrowserContext; release: () => Promise<void> };
type LaunchOptions = { headed: boolean; virtualDesktop: boolean; viewport: { width: number; height: number } };

// Chromium can forward a second launch to the existing window even when
// Patchright reports a launch failure. Take the OS lock before spawning it.
async function launch(root: string, { headed, virtualDesktop, viewport }: LaunchOptions, stopped: () => boolean): Promise<BrowserLease> {
  const profile = resolve(root, 'browser');
  await mkdir(root, { recursive: true });
  const lock = await open(join(root, 'browser.lock'), 'a+');
  // Patchright can reject startup before its timed-out child has exited.
  // Observe only this profile's launch, not other processes in the host.
  const spawning = channel('tracing:child_process.spawn:end');
  let exited: Promise<void> | undefined;
  let browserProcess: ChildProcess | undefined;
  function track(event: unknown) {
    if (!event || typeof event !== 'object' || !('process' in event)) return;
    const child = event.process;
    if (!(child instanceof ChildProcess) || !child.spawnargs.includes(`--user-data-dir=${profile}`)) return;
    // The spawn trace can end before Node assigns the PID.
    browserProcess = child;
    const { promise, resolve: done } = Promise.withResolvers<void>();
    child.once('close', () => done());
    exited = promise;
  }
  async function release() {
    await exited;
    await lock.close();
  }
  let context: BrowserContext | undefined;
  try {
    if (!tryLock(lock.fd)) throw Error('Discord profile is already in use. Stop the other MCP or login session first.');
    const { chromium } = await import('patchright-core').catch((cause: unknown) => {
      throw Error('Cannot load Patchright. Run npm ci and reconnect the MCP.', { cause });
    });
    if (stopped()) throw Error('Discord MCP is shutting down.');
    const executablePath = process.env.DISCORD_MCP_BROWSER_PATH;
    spawning.subscribe(track);
    const launched = await chromium.launchPersistentContext(profile, {
      ...(executablePath ? { executablePath } : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' }),
      headless: !headed,
      viewport,
      reducedMotion: headed ? undefined : 'reduce',
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    try {
      if (virtualDesktop) {
        const browserPid = browserProcess?.pid;
        if (!browserPid) throw Error('Cannot identify the MCP browser process for desktop placement.');
        const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        await promisify(execFile)(shell, [
          '-NoProfile', '-NonInteractive', '-File', join(import.meta.dirname, 'desktop.ps1'), String(browserPid),
        ], { windowsHide: true, timeout: 15_000 });
      }
      launched.setDefaultTimeout(viewTimeout);
      context = launched;
      return { context, release };
    } finally {
      if (!context) await launched.close();
    }
  } finally {
    spawning.unsubscribe(track);
    if (!context) await release();
  }
}

export function browserSession(root: string, { headed = false, virtualDesktop = false, idleMs = 15 * 60_000 } = {}) {
  if (virtualDesktop && process.platform !== 'win32') throw Error('--virtual-desktop requires Windows.');
  const size = /^([1-9]\d*)x([1-9]\d*)$/.exec(process.env.DISCORD_MCP_VIEWPORT ?? '1920x1080');
  if (!size) throw Error('DISCORD_MCP_VIEWPORT must be two positive integers like 1920x1080.');
  const viewport = { width: Number(size[1]), height: Number(size[2]) };
  // Chromium's device metrics override caps each dimension at 10,000,000 CSS pixels.
  if (viewport.width > 10_000_000 || viewport.height > 10_000_000) {
    throw Error('DISCORD_MCP_VIEWPORT dimensions cannot exceed 10,000,000 CSS pixels.');
  }
  let current: BrowserLease | undefined;
  let opening: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  function retire() {
    clearTimeout(timer);
    if (current) {
      const { context, release } = current;
      current = undefined;
      draining = context.browser()!.close().then(release);
    }
    return draining;
  }

  async function start() {
    current = await launch(root, { headed: headed || virtualDesktop, virtualDesktop, viewport }, () => stopped);
    const { context } = current;
    context.once('close', () => {
      if (current?.context === context) retire();
    });
  }

  // MCP serializes calls. A request arriving during idle shutdown must wait
  // for the old browser to release the profile before opening another one.
  async function withPage<T>(run: (page: Page) => Promise<T>) {
    clearTimeout(timer);
    await draining;
    if (stopped) throw Error('Discord MCP is shutting down.');
    if (!current) {
      opening = start();
      try { await opening; } finally { opening = undefined; }
    }
    if (!current || stopped) throw Error('Discord browser closed during startup.');
    const { context } = current;
    try {
      const page = context.pages()[0] ?? await context.newPage();
      return await run(page);
    } finally {
      if (!stopped && current) timer = setTimeout(retire, idleMs).unref();
    }
  }

  async function close() {
    stopped = true;
    await opening;
    await retire();
  }

  return { withPage, close };
}
