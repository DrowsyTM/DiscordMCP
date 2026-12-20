import { chromium } from 'playwright-core';

export function launchBrowser() {
  const executablePath = process.env.DISCORD_MCP_BROWSER_PATH;
  return chromium.launch(executablePath
    ? { executablePath }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
}
