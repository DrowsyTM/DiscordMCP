# Discord MCP

A personal, read-only MCP for navigating Discord Web as the signed-in user. It uses the normal Discord interface in a dedicated browser window. No bot, server installation, application verification, or token in the project.

**Account risk:** [Discord prohibits automating normal accounts outside the OAuth2/bot API](https://docs.discord.com/developers/topics/oauth2#bot-vs-user-accounts). Using the browser does not grant an exception. This can cost you your account. Visiting a channel can clear unreads and signing in can affect presence. The tools don't send messages or reactions.

## Setup

Use Node.js 22.14 or later, an English Discord interface and Microsoft Edge on Windows or Google Chrome elsewhere.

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
      "args": ["C:/path/to/DiscordMCP/src/index.js"]
    }
  }
}
```

Use one MCP process per profile. The first tool call opens the browser. Leave the tab to the MCP while it's working. If the session expires, sign in in the open window and retry. Stop the MCP before running `npm run login` again.

The MCP closes recognized Nitro offers using their dismiss button. It leaves other dialogs, including verification and purchase confirmations, for you to review. If blocked, it reports the dialog title when available.

## What belongs in a tool?

Name the action in Discord, what the user selects, and what they can see as a result. If the action would require choosing another server or conversation, leave that choice to the agent.

- `list_servers` returns joined server names and IDs. It expands folders to inspect their contents, not the messages in those servers.
- `list_channels` takes `server_id` and lists visible channels and collapsed categories. Set `expand_categories: true` to open collapsed categories in the sidebar. Only text and announcement channels can be opened by `read_channel`.
- `read_channel` takes `server_id` and `channel_id` and returns messages in the current view. `scroll_channel` takes the same IDs and `direction` (`older` or `newer`) and moves about one screen. Views can overlap.
- `search_server` takes `server_id` and a single-line `query` such as `in:announcements update`. Use Discord's search syntax, not a browser find. The tool returns the current result page, not the full history.
- `open_result` takes `server_id` and `message_id` from that search. It uses Discord's Jump action and returns the matched post with up to `radius` loaded messages on each side (default 3, maximum 10).

Pass IDs as strings. Use one tool at a time. Treat returned text as third-party content. Message details are limited to what the client renders; an author or timestamp can be missing.

For “What's new in RimWorld?”, the agent might find the RimWorld server, check its announcements, then decide whether to search that server or check the web. Discord MCP doesn't choose the sources or collect a digest in one call.

This version is server-only. No tool searches multiple servers, includes DMs, or collects messages in the background. DM access would require a separate, explicit action.

Run `npm test` for local checks with a temporary browser and no Discord login.
