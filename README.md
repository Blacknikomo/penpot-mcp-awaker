# Penpot MCP Awaker

Electron shell around [penpot.app](https://design.penpot.app) whose job is simple: keep a Penpot
workspace and the [Penpot MCP plugin](https://github.com/penpot/penpot-mcp) alive long enough to
be reliably used by an MCP client.

## The pain we wanted to solve

Using Penpot through the browser worked until it sat in the background for a while.

- Penpot or the plugin iframe could be throttled once the window was hidden or occluded.
- The MCP plugin connection could silently drop while the Penpot page still looked "open".
- After the machine slept or the renderer stalled, the MCP tool would appear dead until you
  manually refreshed Penpot, reopened the plugin, and clicked **Connect** again.

That was fine for casual browsing, but painful for an MCP workflow where the tool is expected to
stay available in the background and recover on its own.

## How we approached it

The app combines three ideas:

### 1. Keep Electron and Chromium from treating the app as backgrounded

- `powerSaveBlocker('prevent-app-suspension')` prevents idle sleep of the app process.
- Optional `prevent-display-sleep` can keep the display awake too.
- Chromium background throttling and renderer backgrounding are disabled.
- The BrowserWindow also has `backgroundThrottling: false`.

This reduces the chance that timers, rendering, or plugin activity get deprioritized just because
the window is not frontmost.

### 2. Make the page and plugin think they are always visible

A preload runs in the main frame and plugin iframes before page code:

- overrides `document.hidden` and `visibilityState`,
- blocks `visibilitychange` and `freeze` events,
- installs a small agent that tracks timer gaps and open WebSockets.

That means Penpot and the MCP plugin do not observe the normal "hidden tab" lifecycle and are much
less likely to pause themselves.

### 3. Watch health continuously and recover automatically

The main process periodically probes the page agent and MCP-related frames:

- if the renderer crashes, hangs, or stops heartbeating, the page is reloaded;
- if the page was frozen for too long, it is reloaded;
- if the MCP WebSocket is down but the local MCP server is reachable, the app tries to recover by
  reopening the plugin and clicking **Connect** automatically;
- if recovery keeps failing, it reloads with exponential backoff instead of thrashing.

The result is not just "stay awake", but "notice failure quickly and self-heal".

## What the app does in practice

- opens Penpot in a dedicated persistent Electron session;
- remembers the last Penpot URL you visited;
- shows MCP connection state in the window title;
- provides an **Awaker** menu with status, manual reload, plugin open/connect actions, and config
  and log shortcuts.

## Development

```sh path=null start=null
npm install
npm start
```

Run a syntax check:

```sh path=null start=null
npm run check
```

## Build a standalone app

```sh path=null start=null
npm run dist
```

To build an app with self-hosted Penpot defaults baked in:

```sh path=null start=null
npm run dist:local
```

`dist:local` reads `.env` from the repo root. Keep that file local; it is git-ignored and meant
for machine-specific addresses. Start from `.env.example`.

Example:

```dotenv path=null start=null
PENPOT_URL=http://localhost:9001/
PENPOT_ALLOWED_ORIGINS=http://localhost:9001,http://vpn-hostname:9001
MCP_PLUGIN_MANIFEST_URL=http://localhost:4400/manifest.json
MCP_WEBSOCKET_URL=ws://localhost:4402
```

Build artifacts are written to `dist/` and are intentionally not tracked by git.

## Configuration

Create `config.json` alongside the app:

- from source: `config.json` in the repository root
- packaged on macOS: `Penpot Awaker.app/config.json`

The app still falls back to the old macOS location `~/Library/Application Support/penpot-electron-awaker/config.json`
if no app-local config exists yet. You can open the active config via **Awaker → Open Config File**.

Example:

```json path=null start=null
{
  "penpotUrl": "https://design.penpot.app/",
  "penpotAllowedOrigins": [
    "https://design.penpot.app"
  ],
  "mcpPluginManifestUrl": "http://localhost:4400/manifest.json",
  "mcpWebSocketUrl": "ws://localhost:4402",
  "autoOpenPlugin": true,
  "autoConnectPlugin": true,
  "preventDisplaySleep": false
}
```

### Self-hosted Penpot (`--url`)

Pass `--url` to open a different Penpot instance, e.g. a self-hosted one running in Docker. It
overrides `config.json` and `PENPOT_URL`. A missing scheme defaults to `http://` for local hosts
and `https://` otherwise.

```sh path=null start=null
npm start -- --url localhost:9001
open -a "dist/mac-arm64/Penpot Awaker.app" --args --url localhost:9001
```

Defaults and timing parameters live in `src/config.js`. Environment overrides are also supported:
`PENPOT_URL`, `PENPOT_ALLOWED_ORIGINS`, `MCP_PLUGIN_MANIFEST_URL`, `MCP_WEBSOCKET_URL`, `AUTO_OPEN_PLUGIN`,
`AUTO_CONNECT_PLUGIN`, and `PREVENT_DISPLAY_SLEEP`.

### Multiple trusted Penpot origins

If your Penpot instance redirects between addresses such as `http://localhost:9001` and a VPN or
Tailscale hostname, keep one as `penpotUrl` and list all acceptable origins in
`penpotAllowedOrigins`. The app will then trust redirects, restore saved URLs, and reload the page
without forcing everything back to a single origin.

```json path=null start=null
{
  "penpotUrl": "http://localhost:9001/",
  "penpotAllowedOrigins": [
    "http://localhost:9001",
    "http://vpn-hostname:9001"
  ]
}
```

You can also set the list from the environment with a comma-separated
`PENPOT_ALLOWED_ORIGINS`.

### Switching between addresses of one Penpot (`penpotHosts`)

When one Penpot instance is reachable under several names (for example `localhost` on the Mac and
a Tailscale hostname), list them as `name=url` pairs. The first one is the default:

```dotenv path=null start=null
PENPOT_HOSTS=vpn=http://vpn-hostname:9001/,localhost=http://localhost:9001/
```

or in `config.json`: `"penpotHosts": ["vpn=http://vpn-hostname:9001/", "localhost=http://localhost:9001/"]`.

Pick the address in **Awaker → Penpot Host**. The choice is saved in `state.json` and the open
windows reload on the same path under the new host. Every Penpot URL (saved URL, startup documents,
reloads, links) is moved onto the chosen host, because Penpot keeps the login per host name. Sign in
once on each host.

Penpot builds export download links from the server's `PENPOT_PUBLIC_URI`. On any other host the
plugin export API returns empty files, so the menu marks those hosts "export unavailable" once the
app has seen the server's public URI. An explicit `--url` turns host switching off.

### Multiple startup documents

You can bake a default set of Penpot documents into the app for local builds. When present, the app
opens those documents on startup if no `--doc` arguments were provided explicitly.

For `dist:local`, set `PENPOT_STARTUP_DOCS` in `.env` as a comma-separated list of query strings or
URLs:

```dotenv path=null start=null
PENPOT_STARTUP_DOCS=screen=workspace&team-id=...&file-id=...&page-id=...,screen=workspace&team-id=...&file-id=...&page-id=...
```

At runtime you can still override the baked defaults with explicit `--doc` arguments.

## Recovery rules

- renderer crash or unresponsive renderer → reload;
- repeated missed heartbeats → reload;
- long timer gap indicating a frozen page → reload;
- stuck page load → reload;
- disconnected MCP plugin with reachable MCP server → reopen and reconnect plugin;
- repeated failed MCP recovery → reload with backoff.

## Caveats

- Auto-reopen uses Penpot's internal plugin loading API and assumes the plugin UI still exposes a
  connect button the app can find.
- Idle sleep can be prevented, but closing the laptop lid will still sleep the machine.
- If the MCP server itself is not running, the app waits instead of endlessly reloading the page.

### Current MCP limitation on older Penpot versions

Opening multiple documents in the awaker does **not** guarantee that all of them can stay connected
to MCP at the same time.

On the self-hosted Penpot stack this project was tested against (`2.19.5`), MCP still behaves as a
single active plugin connection per user token:

- connecting MCP in one Penpot tab can disconnect the previously connected tab;
- multiple awake Penpot tabs are still useful for quick switching and keeping documents loaded;
- only one of those tabs can reliably own the MCP connection at a time.

That means the awaker can keep several Penpot documents alive in one app, but simultaneous
multi-document MCP control depends on the Penpot/MCP version, not only on Electron.

### Upgrade path for real multi-session MCP support

If you want two or more Penpot tabs connected to MCP simultaneously, upgrade the Penpot side as
well as the awaker:

1. Upgrade your self-hosted Penpot deployment to a release that includes upstream multi-session /
   multi-file MCP support.
2. Upgrade the local MCP server and plugin to the **matching** release line for that Penpot
   version. Avoid mixing a newer server with an older Penpot frontend/plugin or vice versa.
3. Rebuild or reconfigure the awaker against the upgraded local endpoints if their URLs changed.
4. After the upgrade, connect MCP in each Penpot tab you want available and use the reported
   session IDs when your MCP client needs to target a specific open document.

In other words: the awaker can keep multiple tabs awake today, but true simultaneous MCP sessions
require a newer Penpot + MCP stack underneath it.
