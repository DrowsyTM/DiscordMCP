import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Page } from 'playwright-core';
import { browserSession } from './browser.ts';
import { createServer } from './tools.ts';

const login = process.argv.includes('--login');
const profile = process.env.DISCORD_MCP_PROFILE || join(homedir(), '.discord-mcp');
const browser = browserSession(profile, { headed: login || process.argv.includes('--headed') });
const { promise: stopped, resolve: stop } = Promise.withResolvers<void>();

async function openDiscord(page: Page) {
  if (!page.url().startsWith('https://discord.com/') ||
      !await page.locator('[data-list-id="guildsnav"], form input[type="password"]').count()) {
    const response = await page.goto('https://discord.com/channels/@me', { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error(`Discord Web unavailable (HTTP ${response?.status()}).`);
  }

  // Playwright polls the predicate's truthiness, so don't return a Promise.
  const state = await page.waitForFunction(interactive => {
    if (location.origin !== 'https://discord.com') return false;
    if (location.pathname === '/login') return !interactive && 'login';
    const nav = document.querySelector('[data-list-id="guildsnav"] [role="treeitem"]');
    if (nav?.checkVisibility()) return 'ready';
    return !interactive && document.querySelector('form input[type="password"]')?.checkVisibility() && 'login';
  }, login, { polling: 200, timeout: login ? 300_000 : 15_000 });
  const status = await state.jsonValue();
  await state.dispose();
  if (status === 'login') {
    throw new Error('Discord login expired. Stop the MCP and run npm run login, then reconnect.');
  }
  return true;
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => stop());

const server = login ? undefined : createServer(run => browser.withPage(async page => {
  await openDiscord(page);
  return run(page);
}));
try {
  if (!server) {
    console.error('Sign in to Discord in the browser. The window will close automatically.');
    const signedIn = await Promise.race([browser.withPage(openDiscord), stopped]);
    if (signedIn) console.error('Discord sign-in complete.');
  } else {
    const onclose = server.server.onclose;
    server.server.onclose = () => {
      stop();
      onclose?.call(server.server);
    };
    process.stdin.once('end', stop);
    process.stdin.once('close', stop);
    await server.connect(new StdioServerTransport());
    await stopped;
  }
} finally {
  await server?.close();
  await browser.close();
}
