import { chromium, type Page } from 'patchright-core';

// setContent and goto load the fixture, not the interaction under test.
// Don't charge cold browser startup to a deliberately short action timeout.
export function setFixtureTimeouts(page: Page, actionTimeout: number) {
  page.setDefaultNavigationTimeout(10_000);
  page.setDefaultTimeout(actionTimeout);
}

export function launchBrowser() {
  const executablePath = process.env.DISCORD_MCP_BROWSER_PATH;
  return chromium.launch(executablePath
    ? { executablePath }
    : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
}
