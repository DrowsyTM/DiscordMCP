import { McpServer, z } from './sdk.js';
import type { ImageContent } from '@modelcontextprotocol/sdk/types.js';
import type { Page } from 'playwright-core';
import { withDialogs } from './dialogs.ts';
import { listChannels, listServers, readServerSnapshot } from './navigation.ts';
import { forgetJump, openResult, readChannel, readRememberedResult, scrollChannel, searchServer } from './messages.ts';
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
            // A boundary read can require a screenshot without moving the pane.
            if (name !== 'open_result' && name !== 'read_channel' && name !== 'scroll_channel') await forgetJump(page);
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

  tool('list_servers', 'Find a joined server by name in servers[]. Returns IDs as strings, including servers inside folders. Does not read conversations.', z.strictObject({}),
    async page => ({ servers: await listServers(page) }), readServerSnapshot);
  tool('list_channels', 'Find channels by name in channels[] for one server. Only readable channels support read_channel. If a channel is missing and collapsed_categories is nonempty, set expand_categories to open them.',
    channels, listChannels, readCurrentView);
  tool('read_channel', 'For recent posts in a known channel start here. Returns visible messages[] oldest first and up to three previews. Opening can mark it read. can_scroll.newer means room below in the loaded view; false alone does not prove recency.',
    channel, readChannel, async (page, args) => {
      // The next open still has to validate the original panel, hit and scroll position.
      await forgetJump(page, args);
      return readCurrentView(page, args);
    });
  tool('scroll_channel', 'Move one screen older or newer in the open channel and read it. Stop when can_scroll is false for that direction. For a distant post use search_server instead of paging through history.',
    scroll, scrollChannel, readCurrentView);
  tool('search_server', 'For older posts or specific matches, search one server, e.g. in:announcements update or in:photos on:2026-01-31 has:image. Returns one page of text hits in messages[]. Use messages[].id with open_result only if you need media or more context.',
    search, async (page, args, signal) => {
      searches.delete(page);
      const result = await searchServer(page, args, signal);
      searches.set(page, { server: args.server_id, ids: new Set(result.messages.map(m => m.id)) });
      return result;
    });
  tool('open_result', 'Use Jump for media or context missing from a search hit. Pass a message ID from the current search results. Radius is loaded messages per side; use 0 for just the hit. Prioritizes the hit for media previews.',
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
