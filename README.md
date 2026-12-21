<p align="center">
  <img src="assets/logo.svg" width="88" height="88" alt="">
</p>
<h1 align="center">Discord MCP — Proof of Concept</h1>
<p align="center">How an AI assistant can search Discord, read messages and inspect shared media through the web interface.</p>
<p align="center">
  <img src="https://img.shields.io/badge/Node.js-24%2B-559b70" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/MCP-stdio-6967d6" alt="MCP over stdio">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-358a90" alt="MIT license"></a>
</p>
<p align="center">
  <a href="#quick-start">Quick start</a> · <a href="#tools">Tools</a> · <a href="#privacy-and-limits">Privacy</a> · <a href="#local-tests">Development</a>
</p>

<a name="account-risk"></a>

> [!WARNING]
> **Discord can terminate your account for using this tool.** [Discord prohibits automating normal user accounts outside its OAuth2/bot API](https://support.discord.com/hc/en-us/articles/115002192352-Automated-User-Accounts-Self-Bots), even for read-only tasks.
>
> The tools worked in live tests, but we don’t know whether Discord detected the activity or will take action against accounts that use them.

This is a technical demonstration, not a recommendation for everyday use. Development and live testing are paused. Future maintenance is not guaranteed.

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="assets/demo-still.webp">
    <img src="assets/demo.webp" width="800" alt="You ask when and where the night ferry leaves. The agent calls list_servers to find Harbor Club, search_server to find the announcement, then open_result to read the attached timetable. It replies: Pier 4 at 21:30.">
  </picture>
  <br>
  <em>Real MCP calls replayed with fictional messages.</em>
</p>

Discord MCP uses your signed-in browser session rather than a bot account. All six tools share one tab and handle one request at a time.

## Quick start

> [!WARNING]
> **[Automating your account can lead to termination.](#account-risk)** Any assistant you connect can read private server channels you can access. Messages and images may reach its model provider. [Check what gets shared](#privacy-and-limits) before connecting.

To try the project without signing in, [run the local tests](#local-tests).

To connect to Discord, you'll need **Node.js 24 or later**, Discord set to **English**, Microsoft Edge on Windows or Google Chrome elsewhere, and an MCP client that supports **stdio**.

### 1. Install and sign in

**Optional:** To use a custom profile or browser, set these environment variables before signing in. Use the same values in your MCP client.

- `DISCORD_MCP_PROFILE` sets the parent directory of `browser/` (default: `~/.discord-mcp`).
- `DISCORD_MCP_BROWSER_PATH` selects a Chromium executable.

From the root of your local copy of this repository, run:

```sh
npm ci
npm run login
```

Sign in directly in the browser window. It closes when your server list appears. Keep your signed-in browser profile private (`~/.discord-mcp/browser` by default). If install scripts are disabled, run `npm run postinstall` before connecting your client.

### 2. Connect your assistant

Run this in the same directory to get the absolute path to the server:

```sh
node -p "require('node:path').resolve('src/index.ts')"
```

Add `discord` to your client's MCP configuration. Replace the example path below with yours. On Windows, use forward slashes in JSON.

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

The browser shows **1920×1080 CSS pixels** by default. To change how much fits in a channel read, add `"env": { "DISCORD_MCP_VIEWPORT": "1280x720" }` alongside `args`. Use positive whole numbers separated by a lowercase `x`.

Restart or reconnect the client. It should discover [six tools](#tools). The browser starts on the first call, so the first lookup can take a few seconds.

### 3. Try it

> Which Discord servers am I in? Just list their names, without opening any channels.

Then name one of your servers and ask a more specific question:

- “What changed in the latest release? Check #announcements and include the date.”
- “Find the discussion about controller support. Show me the button layout they posted.”

<details>
<summary>Browser settings and troubleshooting</summary>

- **Expired login or profile in use:** Only one MCP process or login session can use a profile. Stop the running server before signing in again with `npm run login`, then reconnect.
- **Blocked dialog:** Add `"--headed"` after the script path in `args`, restart the client and call `list_servers` to open the browser. Review any prompt yourself between calls. The server dismisses recognized Nitro offers but leaves verification, purchases and other decisions to you.
- **Windows virtual desktop:** In Windows PowerShell, run `Install-Module VirtualDesktop -RequiredVersion 1.5.11 -Scope CurrentUser` once. Add `"--virtual-desktop"` after the script path in `args` and reconnect. Each launch opens a visible browser and moves it to the second desktop, creating that desktop if needed. The window can appear briefly before moving. Use **Win+Tab** to reach it. The desktop remains after the browser closes. Login stays on your current desktop.
- **Animation settings:** Headless mode requests reduced motion to shorten the Jump highlight. This doesn't change your Discord settings. Login, `--headed` and `--virtual-desktop` use the browser default.

</details>

## Tools

Use names when asking your assistant. When calling tools directly, pass Discord IDs as **strings**.

These are **median response times** from five runs per case in one signed-in Edge tab, before the switch to Patchright. They include image transfer but exclude browser startup and model time. [Measurement details and cold starts](docs/performance.md#individual-tool-calls).

| Tool | What it does | Warm median |
| --- | --- | --- |
| `list_servers` | Lists joined servers and IDs, including those inside folders, without reading messages. | **16 ms** with folders open |
| `list_channels` | Lists visible channels and collapsed categories for a `server_id`. Set `expand_categories: true` to open them. | **2.5 ms** on the selected server |
| `read_channel` | Opens a text or announcement channel by `server_id` and `channel_id`. Returns visible messages oldest first. | **2.5 ms** without an image · **113 ms** with a visible photo |
| `scroll_channel` | Moves the open channel about one screen. Pass both IDs and `direction`: `older` or `newer`. Views can overlap. | **42 ms** to move one screen |
| `search_server` | Searches one `server_id` with a single-line `query`. Returns one page of hits with media labels, not images. | **1.04 s** for 25 hits |
| `open_result` | Jumps to a `message_id` from the current search in that `server_id`. `radius` sets the number of loaded messages on each side: 0–10, default 3. | **2.83 s** to open a photo · **132 ms** to widen context on the same photo |

**For recent posts**, start with `read_channel`. Discord may reopen at an older position. `can_scroll.newer` and `can_scroll.older` describe the loaded view. A `false` value means there's no more room to scroll that way, not that you've found the latest or earliest post.

**For a specific post**, use Discord search syntax such as `in:announcements update` or `in:photos on:2026-01-31 has:image`. Open a hit for images or context. Reopening the same hit rereads the post and captures fresh previews.

- **Post missing from the results?** Narrow the query by channel, date or a distinctive phrase and search again.
- **Filter rejected?** Correct the filter rather than broadening the search.
- **Unfinished search blocking the tool?** Clear the draft yourself in the Discord MCP window. If the window isn't visible, add `"--headed"` after the script path in `args`, restart the client and call `list_servers` to open the window. Clear any remaining draft, then retry your search.

## Privacy and limits

Your assistant can read private server channels you can access. Messages and images may reach its model provider. Read the [account termination warning](#quick-start) before connecting.

- **Server channels only.** No DMs, sending messages, reactions or background collection. Opening channels can clear unreads, and signing in can affect presence.
- **One shared tab.** Overlapping calls are rejected. Another agent can change the channel or search between calls. The browser closes after 15 minutes of inactivity or when the MCP stops. The next call reuses your sign-in, not the tab. Reopen the channel or repeat the search before continuing.
- **Visible content only.** Authors and timestamps can be missing.
- **Review unexpected tool requests.** A Discord post can try to trick your assistant into taking actions you didn't request. If you asked for a summary of #announcements and the assistant asks permission to search a private staff channel, decline the request.
- **Automatic previews.** Reading, scrolling and opening results can send visible Discord-hosted images to your client and model provider. The server captures them in memory without fetching posted links. Clients may retain copies; OMP saves temporary PNGs.

<details>
<summary>How image and GIF previews work</summary>

Each response includes at most **three previews** and **2 MiB of base64 image data**. The opened hit gets priority, then other messages newest first. Opening a hit doesn't wait for nearby attachments to load.

The first MCP content block contains JSON. A message with `"previews":[{"position":1,"block_index":1,"frame_count":1,"kind":"image"}]` has its first tile in `content[1]`. A `gif_samples` strip shows up to three moments from left to right. A `gif_still` shows one observed frame. The server never starts playback or reveals spoilers.

A missing preview carries an `omitted` reason: `hidden` for concealed or obstructed media, `outside_view` for clipping, `unavailable` for unloaded or changed attachments, or `budget` for the response limit. Small interface decorations may appear.

</details>

## Local tests

The tests use temporary browser sessions and local fixtures, so you don't need a Discord login. Install Node.js 24 or later and a browser (Microsoft Edge on Windows or Google Chrome elsewhere), then run these commands from the repository root:

```sh
npm ci
npm run typecheck
npm test
```

Run `node --test --test-name-pattern "property:"` for generated cases only. Set `FC_SEED` to an integer to explore a different sequence. To replay a failure, select that test by name and file, set `FC_SEED` and `FC_PATH` from the fast-check report, then unset both before running other tests.

Keep a concrete regression case for each confirmed bug. Local fixtures can't detect changes to Discord Web itself. See [performance notes](docs/performance.md) for how to compare cold starts, repeat reads and image captures.

## License

[MIT](LICENSE)
