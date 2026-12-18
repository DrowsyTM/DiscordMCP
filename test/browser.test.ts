import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { browserSession } from '../src/browser.ts';

test('interactive login refuses an occupied profile before launching another browser', async () => {
  const root = await mkdtemp(join(tmpdir(), 'discord-profile-'));
  const owner = browserSession(root);
  try {
    const page = await owner.withPage(async page => page);
    const login = spawnSync(process.execPath, ['src/index.ts', '--login'], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, DISCORD_MCP_PROFILE: root, DISCORD_MCP_BROWSER_PATH: join(root, 'missing-browser') },
    });
    assert.equal(login.status, 1);
    assert.match(login.stderr, /Discord profile is already in use/);
    assert.deepEqual(page.context().pages(), [page]);
    assert.equal(await owner.withPage(async p => p === page), true);
  } finally {
    await owner.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('idle shutdown waits for the active call, then reopens with cookies but not the old tab', async () => {
  const root = await mkdtemp(join(tmpdir(), 'discord-idle-'));
  const idleMs = 100;
  const session = browserSession(root, { idleMs });
  const site = 'https://example.invalid/';
  try {
    const first = await session.withPage(async page => {
      await page.context().addCookies([{ url: site, name: 'persistent', value: 'yes', expires: Math.floor(Date.now() / 1000) + 3600 }]);
      return page;
    });
    await session.withPage(async page => {
      assert.equal(page, first);
      await delay(idleMs * 2);
      await page.setContent('<title>Active</title>');
      assert.equal(await page.title(), 'Active');
    });
    await first.context().waitForEvent('close', { timeout: 5000 });
    await session.withPage(async page => {
      assert.notEqual(page, first);
      assert.notEqual(await page.title(), 'Active');
      const cookies = await page.context().cookies(site);
      assert.equal(cookies.find(c => c.name === 'persistent')?.value, 'yes');
    });
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('manual browser closure releases the profile for the next call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'discord-close-'));
  const session = browserSession(root);
  try {
    const page = await session.withPage(async p => p);
    await page.context().close();
    await session.withPage(async reopened => {
      assert.notEqual(reopened, page);
      assert.equal(reopened.context().pages().length, 1);
    });
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
