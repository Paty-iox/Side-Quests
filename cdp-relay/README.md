# CDP Relay

Browser automation for Claude Code. A WebSocket relay that bridges Chrome DevTools Protocol to AI coding assistants via MCP.

```
Claude Code ──► MCP Server ──► Relay Server ──► Chrome Extension ──► Browser Tabs
                 (tools)        (WebSocket)      (chrome.debugger)     (CDP)
```

## What it does

Gives Claude Code full browser control — navigate pages, click elements, fill forms, take screenshots, extract text, manage tabs. All through natural language.

## Setup

### Prerequisites

- Node.js 20.11+
- Chrome 118+

### 1. Install dependencies

```bash
cd cdp-relay
npm install
cd mcp-server && npm install && cd ..
```

### 2. Load the Chrome extension

1. Open `chrome://extensions/`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** → select the `extension/` folder

### 3. Start the relay server

```bash
npm run dev
```

The server starts on `ws://127.0.0.1:18892/ws` and prints an auth token to the console.

### 4. Connect the extension

1. Click the extension icon in Chrome → **Options**
2. Paste the auth token from the server console
3. The relay URL should be `ws://127.0.0.1:18892/ws` (default)
4. Save — the extension connects automatically

### 5. Configure Claude Code

Add to your MCP settings (`~/.claude/settings.json`):

```json
{
  "mcpServers": {
    "cdp-relay-browser": {
      "command": "node",
      "args": ["/path/to/cdp-relay/mcp-server/dist/index.js"]
    }
  }
}
```

Build the MCP server first:

```bash
cd mcp-server && npm run build
```

## Available Tools

| Tool | Description |
|------|-------------|
| `browser_status` | Check relay connection status |
| `browser_list_tabs` | List all open Chrome tabs |
| `browser_open_tab` | Open a new tab (optionally with URL) |
| `browser_navigate` | Navigate a tab to a URL |
| `browser_evaluate` | Run JavaScript in a tab |
| `browser_screenshot` | Capture screenshot (JPEG/PNG) |
| `browser_click` | Click an element by CSS selector |
| `browser_type` | Type text into an element |
| `browser_fill` | Set input value (React/Vue compatible) |
| `browser_get_text` | Extract visible text from page/element |
| `browser_get_html` | Get HTML of page/element |
| `browser_press_key` | Press a keyboard key |
| `browser_scroll` | Scroll page up or down |
| `browser_wait` | Wait for a selector to appear |
| `browser_cookies` | Get cookies for current page |
| `browser_extension_health` | Check extension status and uptime |
| `browser_reload_extension` | Force reload the extension |

## Architecture

### Chrome Extension (`extension/`)

MV3 service worker that connects to the relay server and executes CDP commands via `chrome.debugger`.

- `background.js` — Message routing, tab management, CDP command execution
- `lib/keepalive.js` — Keeps service worker alive (MV3 kills idle workers after 30s)
- `lib/reconnect.js` — Auto-reconnects WebSocket with exponential backoff
- `lib/protocol.js` — Message builder helpers

### Relay Server (`server/`)

WebSocket hub that routes messages between the extension (provider) and MCP clients.

- Token-based authentication (auto-generated on first run, stored in `server/data/token.txt`)
- Heartbeat monitoring (20s ping interval)
- Several clients at once: the relay forwards each command under an id of its own, so every answer goes back to the client that asked
- Health check endpoint at `GET http://127.0.0.1:18892/health`

### MCP Server (`mcp-server/`)

Exposes 17 browser tools to Claude Code via the Model Context Protocol.

- Smart page load detection with exponential backoff polling
- JPEG screenshots by default for smaller payloads
- Multi-strategy tab creation with automatic fallback
- Framework-compatible input filling (React, Vue controlled components)

## Protocol

All communication uses JSON over WebSocket.

**Message types:**

| Category | Messages |
|----------|----------|
| Auth | `auth:challenge` → `auth:response` → `auth:result` |
| Tabs | `tabs:list`, `tab:create`, `tab:attach`, `tab:detach` |
| CDP | `cdp:command` → `cdp:response`, `cdp:event` |
| Health | `heartbeat:ping` → `heartbeat:pong`, `ext:health`, `ext:reload` |

**Error codes:** `AUTH_FAILED`, `TAB_NOT_ATTACHED`, `TAB_NOT_FOUND`, `PROVIDER_OFFLINE`, `CDP_ERROR`, `CDP_TIMEOUT`, `INVALID_MESSAGE`, `RATE_LIMITED`

## Configuration

| Environment Variable | Default | Description |
|---------------------|---------|-------------|
| `CDP_RELAY_PORT` | `18892` | Port of the relay server, also used by the MCP server |
| `CDP_RELAY_URL` | `ws://127.0.0.1:<port>/ws` | Relay address for the MCP server, instead of the one with `CDP_RELAY_PORT` |

To use another port, set `CDP_RELAY_PORT` for the relay server and in the `env` of the MCP settings, and change the relay URL in the extension options:

```json
"cdp-relay-browser": {
  "command": "node",
  "args": ["/path/to/cdp-relay/mcp-server/dist/index.js"],
  "env": { "CDP_RELAY_PORT": "19000" }
}
```

## Project Structure

```
cdp-relay/
├── extension/           Chrome MV3 extension
│   ├── background.js    Service worker
│   ├── manifest.json
│   ├── popup.html/js    Connection status UI
│   ├── options.html/js  Settings (URL, token)
│   └── lib/             Keepalive, reconnect, protocol helpers
├── server/              Relay server
│   ├── test/            Tests of the message routing (`npm test`)
│   └── src/
│       ├── index.ts     HTTP + WebSocket server
│       ├── relay.ts     Message routing
│       ├── auth.ts      Token auth
│       ├── connection.ts
│       └── types.ts     Protocol types
├── mcp-server/          MCP server
│   └── src/
│       ├── index.ts     Tool definitions
│       └── relay-client.ts
└── examples/            Test scripts
```

## License

MIT
