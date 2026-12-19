import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ImageContent } from '@modelcontextprotocol/sdk/types.js';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { withDialogs } from './dialogs.ts';
import { listChannels, listServers } from './navigation.ts';
import { conversation, forgetJump, openResult, readChannel, readRememberedResult, scrollChannel, searchServer } from './messages.ts';
import { stepNewer } from './step.ts';
import { readCurrentView } from './snapshot.ts';

const id = z.string().regex(/^\d{1,20}$/, 'Expected a numeric Discord ID as a string');
const guild = { server_id: id };
const channels = z.strictObject({ ...guild, expand_categories: z.boolean().optional() });
const channel = z.strictObject({ ...guild, channel_id: id });
const scroll = channel.extend({ direction: z.enum(['older', 'newer']) });
// MCP exports the pattern but not RegExp flags. Spell out Cc, Zl and Zp so
// clients without Unicode mode don't reject ordinary letters like p and c.
const query = z.string().max(512).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/, 'Use one line').trim().min(1);

const search = z.strictObject({ ...guild, query });
const jump = z.strictObject({ ...guild, message_id: id, radius: z.number().int().min(0).max(10).default(3) });

export type ListChannelsArgs = z.infer<typeof channels>;
export type ChannelArgs = z.infer<typeof channel>;
export type ScrollArgs = z.infer<typeof scroll>;
export type SearchArgs = z.infer<typeof search>;
export type OpenResultArgs = z.infer<typeof jump>;

export function createServer(
  withPage: <T>(run: (page: Page) => Promise<T>) => Promise<T>,
  openDiscord?: (page: Page) => Promise<boolean>,
) {
  const server = new McpServer({ name: 'discord-read-mcp', version: '0.1.0' });
  let busy = false;
  const searches = new WeakMap<Page, { server: string; ids: Set<string> }>();

  function tool<Shape extends z.ZodRawShape>(
    name: string, description: string, inputSchema: z.ZodObject<Shape, z.core.$strict>,
    action: (page: Page, args: z.output<typeof inputSchema>, signal: AbortSignal) =>
      Promise<string | (Record<string, unknown> & { images?: ImageContent[] })>,
    snapshot?: (page: Page, args: z.output<typeof inputSchema>) => Promise<string | null>,
  ) {
    server.registerTool<never, typeof inputSchema>(name, { description, inputSchema }, async (args, { signal }) => {
      // All calls operate on one tab. Do not let another caller move it mid-read.
      if (busy) throw Error('Discord is busy. Wait for the current action to finish.');
      busy = true;
      let reading: Page | undefined;
      try {
        return await withPage(async page => {
          reading = page;
          signal.throwIfAborted();
          // Only a complete, read-only snapshot can skip navigation and dialog handling.
          if (snapshot && page.url().startsWith('https://discord.com/channels/')) {
            const text = await snapshot(page, args);
            signal.throwIfAborted();
            if (text !== null) return { content: [{ type: 'text' as const, text }] };
            // A sidebar or scroll miss may navigate, expand categories or move the pane.
            // read_channel already checked the scope and may just need a screenshot.
            if (name !== 'open_result' && name !== 'read_channel') await forgetJump(page);
          } else if (name !== 'open_result') {
            await forgetJump(page);
          }
          await openDiscord?.(page);
          if (new URL(page.url()).origin !== 'https://discord.com') throw Error('Discord Web is not open. Reconnect the MCP.');
          signal.throwIfAborted();
          const output = await withDialogs(page, () => action(page, args, signal));
          if (typeof output === 'string') return { content: [{ type: 'text' as const, text: output }] };
          const { images = [], ...result } = output;
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }, ...images] };
        });
      } catch (error) {
        if (reading && !reading.isClosed()) await forgetJump(reading);
        // The SDK sends error.message to the caller. Keep browser call logs,
        // local profile paths and DOM previews out of tool results.
        if (!(error instanceof Error)) throw error;
        if ('path' in error) {
          throw Error('Cannot access the Discord browser profile. Check the profile directory and permissions.', { cause: error });
        }
        if (error.name === 'TimeoutError') {
          throw Error('Discord did not show the expected view. Check the channel and connection or restart with --headed to inspect Discord.', { cause: error });
        }
        if (/^(?:browserType|page|locator|elementHandle|browserContext)\./.test(error.message)) {
          throw Error(`Browser action failed (${error.message.split(':')[0]}). Restart with --headed to inspect Discord.`, { cause: error });
        }
        throw error;
      } finally {
        busy = false;
      }
    });
  }

  tool('list_servers', 'List joined Discord servers by name and ID, including folders. Does not read conversations.', z.strictObject({}),
    async page => ({ servers: await listServers(page) }));
  tool('list_channels', 'List visible channels and collapsed categories in one server. Set expand_categories to open the categories in the sidebar. Only readable channels support read_channel.',
    channels, listChannels, readCurrentView);
  tool('read_channel', 'Open a text or announcement channel and read visible messages with up to three inline image or GIF previews. Opening a channel can mark it read.',
    channel, readChannel, async (page, args) => {
      // The next open still has to validate the original panel, hit and scroll position.
      await forgetJump(page, args);
      return readCurrentView(page, args);
    });
  tool('scroll_channel', 'Scroll the open channel one screen toward older or newer messages and read the new view with inline media previews.',
    scroll, async (page, args, signal) => {
      if (args.direction === 'newer') {
        const step = await stepNewer(page, args, signal);
        if (step === 'moved') return conversation(page, args.server_id, args.channel_id);
        if (step !== null) return step;
      }
      return scrollChannel(page, args);
    }, readCurrentView);
  tool('search_server', 'Search one open server using the Discord search bar. Use native syntax, e.g. in:announcements update. Returns the current page, not a complete history.',
    search, async (page, args, signal) => {
      searches.delete(page);
      const result = await searchServer(page, args, signal);
      searches.set(page, { server: args.server_id, ids: new Set(result.messages.map(m => m.id)) });
      return result;
    });
  tool('open_result', 'Jump to a message ID from the current search results and read the surrounding loaded conversation, prioritizing the hit for media previews. Radius is messages per side.',
    jump, async (page, args, signal) => {
      const lastSearch = searches.get(page);
      if (lastSearch?.server !== args.server_id || !lastSearch.ids.has(args.message_id)) {
        await forgetJump(page);
        throw Error('Run search_server again and select a message from its results.');
      }
      return openResult(page, args, signal);
    }, (page, args) => {
      const search = searches.get(page);
      return search?.server === args.server_id && search.ids.has(args.message_id)
        ? readRememberedResult(page, args) : Promise.resolve(null);
    });
  return server;
}
