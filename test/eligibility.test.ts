import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConversation } from '../src/media.ts';
import { readView } from '../src/messages.ts';
import { launchBrowser } from '../test-support/browser.ts';
import { duringCapture, solid } from '../test-support/images.ts';

test('a capture can hide itself and reveal a later tile after a run of rejections', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const png = await solid('blue', 16, 16);
  await page.route('**/*', route => route.fulfill({ contentType: 'image/png', body: png }));
  const tile = (style = '') => `<span class="imageWrapper_test" style="${style}"><img src="https://media.discordapp.net/attachments/222/1/blue.png"></span>`;
  const outside = tile('position:absolute;left:-100px');
  await page.setContent(`<div role="group"><ol><li id="chat-messages-222-10"><div role="article">
    <div id="message-accessories-10">${outside}${tile('visibility:hidden')}${tile()}${outside}${tile('visibility:hidden')}</div>
  </div></li></ol></div>`);
  duringCapture(t, page, () => page.evaluate(() => {
    const tiles = document.querySelectorAll('span');
    tiles[2].style.visibility = 'hidden';
    tiles[4].style.visibility = 'visible';
  }));
  const { messages, images } = await readConversation(page, page.locator('ol'), '222', {}, readView);
  assert.deepEqual(messages[0].previews, [
    { position: 1, omitted: 'outside_view' }, { position: 2, omitted: 'hidden' },
    { position: 3, omitted: 'hidden' }, { position: 4, omitted: 'outside_view' },
    { position: 5, block_index: 1, kind: 'image', frame_count: 1 }
  ]);
  assert.equal(images.length, 1);
});
