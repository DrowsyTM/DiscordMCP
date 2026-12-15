# Discord MCP

A personal, read-only MCP for navigating Discord as the signed-in user. The agent decides where to look next. Each tool corresponds to an action the user can take in Discord, with the same scope and visibility. This does not require simulating mouse clicks.

## What belongs in a tool?

Name the action in Discord, what the user selects, and what they can see as a result. If the action would require choosing another server or conversation, leave that choice to the agent.

- **Find a server.** List joined servers or find one by name. Seeing the list of servers does not mean searching their messages.
- **Browse a server.** Inspect its visible channels, read a selected channel, or navigate to a message and its surrounding conversation.
- **Search one server.** Select a single server and use Discord's built-in search operators. Never interpret an omitted server as “all servers” or silently repeat a query across servers.
- **Read or search DMs explicitly.** Use a separate tool for a selected DM or group DM. Server tools never include private conversations, even when a search finds nothing.

For “What's new in RimWorld?”, the agent might find the RimWorld server, check its announcements, then decide whether to search that server or check the web. Discord MCP doesn't choose the sources or collect a digest in one call.

## First milestone: `list_servers`

Return the signed-in user's joined servers by name and ID, so two servers with the same name remain distinguishable. Compare the result with the user's Discord server list. An unavailable client or failed authorization must not look like an empty list. No channel contents or DMs are needed.

Start by investigating Discord's [desktop RPC](https://docs.discord.com/developers/topics/rpc) `GET_GUILDS` command. The access method is not decided. Verify each capability before adding the next: channel listing, channel reading, message navigation, then search.

Historical search is useful, not a prerequisite. The first milestone needs no background collection, local message index, or adapter framework.
