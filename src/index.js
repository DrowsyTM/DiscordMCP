import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { chromium } from 'playwright-core';
import { createServer } from './tools.js';

const login = process.argv.includes('--login');
const profile = join(process.env.DISCORD_MCP_PROFILE || join(homedir(), '.discord-mcp'), 'browser');
const executablePath = process.env.DISCORD_MCP_BROWSER_PATH;
const { promise: stopped, resolve: stop } = Promise.withResolvers();
let closing = false;
let contextPromise;
let page;

async function launch() {
  const context = await chromium.launchPersistentContext(profile, {
    ...(executablePath ? { executablePath } : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' }),
    headless: false,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  context.setDefaultTimeout(8_000);
  context.once('close', () => {
    contextPromise = undefined;
    page = undefined;
  });
  page = context.pages()[0];
  return context;
}

// Tool calls are serialized. Keep the launch promise so shutdown can also await it.
async function getPage() {
  if (closing) throw new Error('Discord MCP is shutting down.');
  const fresh = !contextPromise;
  contextPromise ??= launch().catch(error => {
    contextPromise = undefined;
    throw error;
  });
  const context = await contextPromise;
  if (!page || page.isClosed()) page = await context.newPage();
  if (fresh || !page.url().startsWith('https://discord.com/') ||
      !await page.locator('[data-list-id="guildsnav"], form input[type="password"]').count()) {
    const response = await page.goto('https://discord.com/channels/@me', { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error(`Discord Web unavailable (HTTP ${response?.status()}).`);
  }

  // Playwright polls the predicate's truthiness, so don't return a Promise.
  const state = await page.waitForFunction(interactive => {
    if (location.origin !== 'https://discord.com') return false;
    if (location.pathname === '/login' || document.querySelector('form input[type="password"]')?.checkVisibility()) {
      return !interactive && 'login';
    }
    const nav = document.querySelector('[data-list-id="guildsnav"] [role="treeitem"]');
    return nav?.checkVisibility() && 'ready';
  }, login, { polling: 200, timeout: login ? 300_000 : 15_000 });
  const status = await state.jsonValue();
  await state.dispose();
  if (status === 'login') {
    throw new Error('Sign in to Discord in the open browser, then retry. Alternatively, stop the MCP server and run npm run login.');
  }
  return page;
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => stop());

const server = login ? undefined : createServer(getPage);
try {
  if (login) {
    console.error('Sign in to Discord in the browser. The window will close automatically.');
    const signedIn = await Promise.race([getPage(), stopped]);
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
  closing = true;
  await server?.close();
  const context = await contextPromise;
  await context?.close();
}
