import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import { readMessages } from '../src/messages.ts';
import { launchBrowser } from '../test-support/browser.ts';
import { testClient } from '../test-support/tools.ts';

const server = '100000000000000001';
const channel = '200000000000000002';
const ids = ['300000000000000001', '300000000000000002', '300000000000000003'];
let browser: Browser;
let page: Page;

before(async () => {
  browser = await launchBrowser();
  page = await browser.newPage();
});

after(() => browser?.close());

// Each Discord timeline row has its own wrapper. Search can render the exact
// same IDs elsewhere on the page, and a continuation can omit its author.
function transcript(channelId: string) {
  const rows = ids.map((id, i) => `<div><li id="chat-messages-${channelId}-${id}">
    <div role="article" aria-labelledby="message-username-${ids[0]} message-content-${id}">
      ${i === 0 ? `<span id="message-username-${id}">Jo</span>` : ''}
      <time id="message-timestamp-${id}" datetime="2026-10-01T00:0${i}:00.000Z"></time>
      <div id="message-content-${id}">Post ${i}</div>
    </div></li><span></span></div>`).join('');
  return `<aside><div id="message-username-${ids[0]}">Wrong author</div></aside>
    <main><div role="group"><ol data-list-id="chat-messages">${rows}</ol></div></main>`;
}

test('jump context follows the timeline, not DOM siblings or search-panel IDs', async () => {
  await page.setContent(transcript(channel));
  const rows = await page.locator('ol').evaluate(readMessages, { channelId: channel, around: ids[1], radius: 1 });
  assert.deepEqual(rows.map(m => [m.id, m.author, m.content]), ids.map((id, i) => [id, 'Jo', `Post ${i}`]));
  assert.equal(rows[1].timestamp, '2026-10-01T00:01:00.000Z');
});

test('media-only posts retain image labels without passing URLs to the agent', async () => {
  await page.setContent(transcript(channel).replace('Post 1', '<img alt=":wave:" width="16" height="16">'));
  const [post] = await page.locator('ol').evaluate(readMessages, { channelId: channel, around: ids[1], radius: 0 });
  assert.deepEqual(post.media, [':wave:']);
});

test('stale timeline cannot appear as the requested channel or an empty result', async () => {
  await page.setContent(transcript(channel));
  await assert.rejects(page.locator('ol').evaluate(readMessages, { channelId: '400000000000000001' }), /channel/i);
  await assert.rejects(page.locator('ol').evaluate(readMessages, { channelId: channel, around: '400000000000000001', radius: 1 }), /message/i);
});

test('server tools reject missing, mixed, DM and multi-line scopes before touching the session', async () => {
  const { client, connect } = testClient('scope-test', () => { throw Error('Unexpected browser access'); });
  await connect();
  try {
    const search = (await client.listTools()).tools.find(tool => tool.name === 'search_server');
    const query = search?.inputSchema.properties?.query;
    assert.ok(query && 'pattern' in query && typeof query.pattern === 'string');
    const clientPattern = new RegExp(query.pattern);
    assert.ok(clientPattern.test('in:memespam'));
    assert.ok(clientPattern.test('Zl Café {patch}'));
    for (const control of ['\t', '\n', '\r', '\u0085', '\u2028', '\u2029']) {
      assert.equal(clientPattern.test(`first${control}second`), false);
    }
    for (const args of [
      { query: 'news' }, { server_id: '@me', query: 'news' },
      { server_id: server, query: 'news', dm_id: channel },
      { server_id: server, query: 'hi\nthere' }, { server_id: server, query: '  ' }
    ]) {
      const result = await client.callTool({ name: 'search_server', arguments: args });
      assert.equal(result.isError, true);
      assert.ok(!('toolResult' in result));
      assert.equal(result.content[0].type, 'text');
      assert.match(result.content[0].text, /validation error/i);
    }
  } finally {
    await client.close();
  }
});
