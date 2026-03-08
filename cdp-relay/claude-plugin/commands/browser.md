---
description: Control Chrome browser tabs using natural language via CDP relay
argument-hint: [what to do in the browser]
allowed-tools: [mcp__cdp-relay-browser__browser_status, mcp__cdp-relay-browser__browser_list_tabs, mcp__cdp-relay-browser__browser_navigate, mcp__cdp-relay-browser__browser_evaluate, mcp__cdp-relay-browser__browser_screenshot, mcp__cdp-relay-browser__browser_click, mcp__cdp-relay-browser__browser_type, mcp__cdp-relay-browser__browser_get_text, mcp__cdp-relay-browser__browser_get_html, mcp__cdp-relay-browser__browser_press_key, mcp__cdp-relay-browser__browser_scroll, mcp__cdp-relay-browser__browser_wait, mcp__cdp-relay-browser__browser_cookies, Bash]
---

# Browser Control via CDP Relay

You have access to browser control tools through the CDP Relay MCP server. These tools let you control real Chrome tabs via the Chrome DevTools Protocol.

## Setup Check

First, call `browser_status` to verify the relay server is running and the Chrome extension is connected. If it's not connected:
1. The relay server may need to be started: `cd /Users/p/Projects/cdp-relay && npm run dev`
2. The Chrome extension "CDP Relay Provider" must be loaded and connected

## Available Tools

- **browser_status** - Check connection status
- **browser_list_tabs** - List all Chrome tabs with IDs
- **browser_navigate** - Go to a URL in a tab
- **browser_evaluate** - Run JavaScript in a tab
- **browser_screenshot** - Take a screenshot
- **browser_click** - Click an element by CSS selector
- **browser_type** - Type text into an input
- **browser_press_key** - Press keyboard keys (Enter, Tab, etc)
- **browser_get_text** - Get visible text from the page
- **browser_get_html** - Get HTML of the page or element
- **browser_scroll** - Scroll up or down
- **browser_wait** - Wait for an element to appear
- **browser_cookies** - Get page cookies

## Workflow

1. Always start with `browser_status` or `browser_list_tabs`
2. Use tab IDs from the list in subsequent commands
3. Tabs are auto-attached when you first interact with them
4. Use `browser_evaluate` for anything the specific tools don't cover

## User Request

The user wants: $ARGUMENTS

Carry out this request using the browser tools. Start by checking status, then list tabs to find the right one (or navigate to a new URL), then execute the requested actions. Narrate what you're doing at each step.
