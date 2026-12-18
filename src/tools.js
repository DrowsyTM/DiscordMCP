import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { withDialogs } from './dialogs.js';
import { listChannels, listServers } from './navigation.js';
import { openResult, readChannel, scrollChannel, searchServer } from './messages.js';

const id = z.string().regex(/^\d{1,20}$/, 'Expected a numeric Discord ID as a string');
const guild = { server_id: id };
const channel = { ...guild, channel_id: id };
// MCP exports the pattern but not RegExp flags. Spell out Cc, Zl and Zp so
// clients without Unicode mode don't reject ordinary letters like p and c.
const query = z.string().max(512).regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/, 'Use one line').trim().min(1);

export function createServer(getPage) {
  const server = new McpServer({ name: 'discord-read-mcp', version: '0.1.0' });
  let busy = false;
  let lastSearch;

  function tool(name, description, shape, action) {
    server.registerTool(name, { description, inputSchema: z.strictObject(shape) }, async (args, { signal }) => {
      // All calls operate on one tab. Do not let another caller move it mid-read.
      if (busy) throw Error('Discord is busy. Wait for the current action to finish.');
      busy = true;
      try {
        const page = await getPage();
        if (new URL(page.url()).origin !== 'https://discord.com') throw Error('Open Discord Web in the MCP browser.');
        signal.throwIfAborted();
        const { images = [], ...result } = await withDialogs(page, () => action(page, args, signal));
        return { content: [{ type: 'text', text: JSON.stringify(result) }, ...images] };
      } catch (error) {
        // The SDK sends error.message to the caller. Keep browser call logs,
        // local profile paths and DOM previews out of tool results.
        if (error.name === 'TimeoutError') {
          throw Error('Discord did not show the expected view. Check the browser window, selected channel and connection.', { cause: error });
        }
        if (/^(?:browserType|page|locator|elementHandle|browserContext)\./.test(error.message)) {
          throw Error(`Browser action failed (${error.message.split(':')[0]}). Check the dedicated Discord window.`, { cause: error });
        }
        throw error;
      } finally {
        busy = false;
      }
    });
  }

  tool('list_servers', 'List joined Discord servers by name and ID, including folders. Does not read conversations.', {},
    async page => ({ servers: await listServers(page) }));
  tool('list_channels', 'List visible channels and collapsed categories in one server. Set expand_categories to open the categories in the sidebar. Only readable channels support read_channel.',
    { ...guild, expand_categories: z.boolean().optional() }, listChannels);
  tool('read_channel', 'Open a text or announcement channel and read visible messages with up to three inline image or GIF previews. Opening a channel can mark it read.', channel, readChannel);
  tool('scroll_channel', 'Scroll the open channel one screen toward older or newer messages and read the new view with inline media previews.',
    { ...channel, direction: z.enum(['older', 'newer']) }, scrollChannel);
  tool('search_server', 'Search one open server using the Discord search bar. Use native syntax, e.g. in:announcements update. Returns the current page, not a complete history.',
    { ...guild, query }, async (page, args, signal) => {
      lastSearch = undefined;
      const result = await searchServer(page, args, signal);
      lastSearch = { page, server: args.server_id, ids: new Set(result.messages.map(m => m.id)) };
      return result;
    });
  tool('open_result', 'Jump to a message ID from the current search results and read the surrounding loaded conversation, prioritizing the hit for media previews. Radius is messages per side.',
    { ...guild, message_id: id, radius: z.number().int().min(0).max(10).default(3) }, async (page, args, signal) => {
      if (lastSearch?.page !== page || lastSearch.server !== args.server_id || !lastSearch.ids.has(args.message_id)) {
        throw Error('Select a message returned by the last search_server call for this server.');
      }
      return openResult(page, args, signal);
    });
  return server;
}
