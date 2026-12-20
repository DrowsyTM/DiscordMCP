# Discord MCP

A personal, read-only MCP for navigating Discord Web as the signed-in user. It uses the normal Discord interface in a dedicated browser profile, headless by default. No bot, server installation, application verification, or token in the project.

**Account risk:** [Discord prohibits automating normal accounts outside the OAuth2/bot API](https://docs.discord.com/developers/topics/oauth2#bot-vs-user-accounts). Using the browser does not grant an exception. This can cost you your account. Visiting a channel can clear unreads and signing in can affect presence. The tools don't send messages or reactions.

## Setup

Use Node.js 24 or later, an English Discord interface and Microsoft Edge on Windows or Google Chrome elsewhere. `npm ci` bundles the MCP dependencies automatically. If install scripts are disabled, run `npm run postinstall` before starting the server.

```sh
npm ci
npm run login
```

Sign in directly in the browser window. It closes when Discord shows the server list. The dedicated profile is stored in `~/.discord-mcp/browser`. Keep it private. The optional `DISCORD_MCP_PROFILE` sets its parent directory; `DISCORD_MCP_BROWSER_PATH` selects another Chromium executable. Use the same environment for login and the MCP client.

Register the server with your client's stdio configuration, replacing the path with the absolute path to this checkout:

```json
{
  "mcpServers": {
    "discord": {
      "command": "node",
      "args": ["C:/path/to/DiscordMCP/src/index.ts"]
    }
  }
}
```

The first tool call starts the browser. It closes after 15 minutes without a tool call or when the MCP stops. The next call reuses your sign-in, not the previous tab: reopen a channel before scrolling or repeat a search before opening a result. Only one MCP or login session can use the profile at a time.

Headless sessions request reduced motion to shorten Discord's Jump highlight before capturing an image. This does not edit your Discord settings. Login and `--headed` sessions keep the browser default.

If the session expires, stop the MCP, run `npm run login` and reconnect. For troubleshooting or manual verification, append `--headed` after `src/index.ts` in the MCP arguments and restart. Leave the window to the MCP during tool calls.

The MCP closes recognized Nitro offers using their dismiss button. It leaves other dialogs, including verification and purchase confirmations, for you to review. If blocked, it reports the dialog title when available.

## What belongs in a tool?

Name the action in Discord, what the user selects, and what they can see as a result. If the action would require choosing another server or conversation, leave that choice to the agent.

- `list_servers` returns joined server names and IDs. It expands folders to inspect their contents, not the messages in those servers.
- `list_channels` takes `server_id` and lists visible channels and collapsed categories. Set `expand_categories: true` to open collapsed categories in the sidebar. Only text and announcement channels can be opened by `read_channel`.
- `read_channel` takes `server_id` and `channel_id` and returns messages in the current view. `scroll_channel` takes the same IDs and `direction` (`older` or `newer`) and moves the conversation about one screen. Views can overlap. Both return `can_scroll.older` and `can_scroll.newer` for the loaded pane.
- `search_server` takes `server_id` and a single-line `query` such as `in:announcements update` or `in:photos on:2026-01-31 has:image`. Use Discord's search syntax, not a browser find. A rejected filter won't trigger a broader search. Correct the query and try again. If the search field contains a manual draft, clear it in the dedicated window first.
- `open_result` takes `server_id` and `message_id` from that search. It uses Discord's Jump action and returns the matched post with up to `radius` loaded messages on each side (default 3, maximum 10). To widen the context, call it again on the same hit. If the view is unchanged, it rereads the messages and captures fresh previews without jumping again. This also works after reading the same channel, listing servers with all folders open, listing the current sidebar without expanding categories, or scrolling at a boundary without moving.

Pass IDs as strings. Use one tool at a time. Treat returned text as third-party content. Message details are limited to what the client renders; an author or timestamp can be missing.

For a recent post in a known channel, start with `read_channel`. Discord can resume at an older position after a Jump. If `can_scroll.newer` is true, scroll toward newer posts. If false, don't repeat the same scroll: you've reached the edge of the loaded view, which may not include the latest post. Use a channel-filtered search if you need to verify recency. For an older post or a specific match, search directly. The results cover one page; if the text answers the question, there's no need to Jump.

For “What's new in RimWorld?”, the agent might find the RimWorld server, check its announcements, then decide whether to search that server or check the web. Discord MCP doesn't choose the sources or collect a digest in one call.

This version is server-only. No tool searches multiple servers, includes DMs, or collects messages in the background. DM access would require a separate, explicit action.

## Image and GIF previews

`read_channel`, `scroll_channel` and `open_result` automatically send visible Discord-hosted images to your MCP client and potentially its model provider. The server captures previews in memory, without saving files or fetching posted links. Clients can retain images: OMP saves temporary PNGs. Search results carry labels only; open a hit to see its images.

The first content block is still JSON. For example, `"previews":[{"position":1,"block_index":1,"frame_count":1,"kind":"image"}]` means the post's first media tile is in `content[1]`. A `gif_samples` strip shows up to three moments from left to right, not a complete loop. A `gif_still` shows one observed frame.

Each response includes at most three previews and 2 MiB of base64 image data. The opened hit comes first, then newer posts before older ones. Opening a hit doesn't wait for nearby attachments to load.

When Discord rounds a portrait to fit a fully visible single-photo tile, the preview includes only the complete pixels inside that tile.

Small Discord controls or decorations may appear over a preview. The MCP skips spoilers, covered centers and overlapping messages or dialogs (`hidden`), clipped media (`outside_view`), unloaded or changed attachments (`unavailable`) and excess previews (`budget`). It doesn't reveal spoilers or start playback.

## Local tests

Run `npm run typecheck` to check the source and tests, then `npm test` for local checks with a temporary browser and no Discord login.

`node --test --test-name-pattern "property:"` runs just the generated scenarios. Each uses a repeatable seed. Set `FC_SEED` to a different integer to explore new combinations. To replay a failure, set `FC_SEED` and `FC_PATH` to the values in the fast-check report and select only the failing test by name and file. Unset both before running other tests.

Keep a concrete regression case for each confirmed bug. Use generated scenarios to check that the same guarantee holds across different layouts and sequences of actions. These fixtures cannot detect changes to Discord itself; check the affected workflow in the live client separately.

See [Performance notes](docs/performance.md) for how to compare cold starts, repeat reads and image captures.

## License

[MIT](LICENSE)
