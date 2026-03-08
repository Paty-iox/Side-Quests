import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { listTabs, attachTab, detachTab, cdp, ensureConnected, send, createTab } from './relay-client.js';

// Coerce tabId from string to number (LLMs sometimes pass "123" instead of 123)
const tabIdSchema = z.coerce.number().describe('Tab ID');

const server = new McpServer({
  name: 'cdp-relay-browser',
  version: '1.0.0',
});

// Track which tabs we've attached to
const attachedTabs = new Set<number>();

// Track if relay tab:create works (skip it after first failure to save 5s per call)
let relayTabCreateWorks: boolean | null = null; // null = unknown, true/false = tested

async function ensureAttached(tabId: number): Promise<void> {
  if (!attachedTabs.has(tabId)) {
    await attachTab(tabId);
    attachedTabs.add(tabId);
  }
}

// --- Tools ---

server.tool(
  'browser_status',
  'Check if the CDP relay is running and the extension is connected. Call this first.',
  {},
  async () => {
    try {
      await ensureConnected();
      const tabs = await listTabs();
      const attached = tabs.filter(t => t.attached);
      return {
        content: [{
          type: 'text',
          text: `Connected. ${tabs.length} tabs open, ${attached.length} attached.\n\n` +
            tabs.map(t => `${t.attached ? '[ATTACHED] ' : ''}[${t.tabId}] ${t.title}\n  ${t.url}`).join('\n'),
        }],
      };
    } catch (e: any) {
      return { content: [{ type: 'text', text: `Not connected: ${e.message}` }] };
    }
  }
);

server.tool(
  'browser_list_tabs',
  'List all open Chrome tabs with their IDs, titles, and URLs.',
  {},
  async () => {
    const tabs = await listTabs();
    return {
      content: [{
        type: 'text',
        text: tabs.map(t =>
          `${t.attached ? '[ATTACHED] ' : ''}[${t.tabId}] ${t.title}\n  ${t.url}`
        ).join('\n'),
      }],
    };
  }
);

server.tool(
  'browser_open_tab',
  'Open a new Chrome tab, optionally navigating to a URL. Returns the new tab ID. Use this when you need a fresh tab or when the only available tabs are chrome:// URLs.',
  { url: z.string().optional().describe('URL to open (default: new empty tab)') },
  async ({ url }) => {
    // Strategy 1: Try relay-based tab creation (skip if known broken)
    if (relayTabCreateWorks !== false) {
      try {
        const result = await Promise.race([
          createTab(url),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Tab create timeout')), 5000)
          ),
        ]);
        relayTabCreateWorks = true;
        attachedTabs.add(result.tabId);
        return {
          content: [{
            type: 'text',
            text: `Opened new tab [${result.tabId}]${url ? ` at ${url}` : ''}\nTitle: ${result.title || 'New Tab'}`,
          }],
        };
      } catch {
        relayTabCreateWorks = false; // Don't try again this session
      }
    }

    // Strategy 2: Use Target.createTarget via CDP on any attached tab
    // This is the most reliable fallback - creates a new browser tab directly
    try {
      const tabs = await listTabs();
      const attachedTab = tabs.find((t: any) => t.attached);
      if (attachedTab) {
        const targetUrl = url || 'about:blank';
        const result = await cdp(attachedTab.tabId, 'Target.createTarget', { url: targetUrl });
        if (result?.targetId) {
          // Wait for the new tab to appear in Chrome's tab list
          await new Promise(r => setTimeout(r, 1500));
          const newTabs = await listTabs();
          const knownIds = new Set(tabs.map((t: any) => t.tabId));
          const newTab = newTabs.find((t: any) => !knownIds.has(t.tabId));
          if (newTab) {
            try {
              await attachTab(newTab.tabId);
              attachedTabs.add(newTab.tabId);
            } catch { /* might already be attached */ }
            return {
              content: [{
                type: 'text',
                text: `Opened new tab [${newTab.tabId}] via Target.createTarget${url ? ` at ${url}` : ''}\nTitle: ${newTab.title || 'New Tab'}`,
              }],
            };
          }
        }
      }
    } catch {
      // Strategy 2 failed, try link click fallback
    }

    // Strategy 3: Programmatic link click (bypasses popup blocker)
    try {
      const tabs = await listTabs();
      const attachedTab = tabs.find((t: any) => t.attached && !t.url.startsWith('chrome://'));
      if (attachedTab) {
        const targetUrl = url || 'about:blank';
        const escapedUrl = targetUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        await cdp(attachedTab.tabId, 'Runtime.evaluate', {
          expression: `(() => {
            const a = document.createElement("a");
            a.href = "${escapedUrl}";
            a.target = "_blank";
            a.rel = "noopener";
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            return true;
          })()`,
          returnByValue: true,
        });
        await new Promise(r => setTimeout(r, 1500));
        const newTabs = await listTabs();
        const knownIds = new Set(tabs.map((t: any) => t.tabId));
        const newTab = newTabs.find((t: any) => !knownIds.has(t.tabId));
        if (newTab) {
          try {
            await attachTab(newTab.tabId);
            attachedTabs.add(newTab.tabId);
          } catch { /* might already be attached */ }
          return {
            content: [{
              type: 'text',
              text: `Opened new tab [${newTab.tabId}] via link click${url ? ` at ${url}` : ''}\nTitle: ${newTab.title || 'New Tab'}`,
            }],
          };
        }
      }
    } catch {
      // Strategy 3 failed
    }

    // Strategy 4: Navigate an existing non-chrome tab (last resort)
    try {
      const tabs = await listTabs();
      const usableTab = tabs.find((t: any) => !t.url.startsWith('chrome://') && !t.url.startsWith('chrome-extension://'));
      if (usableTab && url) {
        await ensureAttached(usableTab.tabId);
        await cdp(usableTab.tabId, 'Page.navigate', { url });
        await new Promise(r => setTimeout(r, 2000));
        const result = await cdp(usableTab.tabId, 'Runtime.evaluate', { expression: 'document.title' });
        attachedTabs.add(usableTab.tabId);
        return {
          content: [{
            type: 'text',
            text: `Navigated existing tab [${usableTab.tabId}] to ${url} (tab creation unavailable)\nTitle: ${result?.result?.value || 'unknown'}`,
          }],
        };
      }
    } catch {
      // All strategies failed
    }

    return {
      content: [{
        type: 'text',
        text: 'Failed to open new tab. All strategies exhausted. Ensure at least one non-chrome:// tab is open and attached.',
      }],
    };
  }
);

server.tool(
  'browser_navigate',
  'Navigate a tab to a URL. Attaches to the tab if needed.',
  { tabId: tabIdSchema, url: z.string().describe('URL to navigate to') },
  async ({ tabId, url }) => {
    await ensureAttached(tabId);
    await cdp(tabId, 'Page.enable', {});
    await cdp(tabId, 'Page.navigate', { url });
    // Smart page load detection: poll readyState with exponential backoff, max 8s
    let title = 'unknown';
    const deadline = Date.now() + 8000;
    let delay = 100;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, delay));
      try {
        const r = await cdp(tabId, 'Runtime.evaluate', {
          expression: '({ ready: document.readyState, title: document.title })',
          returnByValue: true,
        });
        const state = r?.result?.value;
        if (state?.title) title = state.title;
        if (state?.ready === 'complete' || state?.ready === 'interactive') break;
      } catch {
        // Page might be mid-navigation, context destroyed — keep polling
      }
      delay = Math.min(delay * 1.5, 500); // backoff: 100 → 150 → 225 → 337 → 500ms
    }
    return {
      content: [{ type: 'text', text: `Navigated to: ${url}\nPage title: ${title}` }],
    };
  }
);

server.tool(
  'browser_evaluate',
  'Run JavaScript in a tab and return the result. Attaches if needed.',
  {
    tabId: tabIdSchema,
    expression: z.string().describe('JavaScript expression to evaluate'),
  },
  async ({ tabId, expression }) => {
    await ensureAttached(tabId);
    const result = await cdp(tabId, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const val = result?.result;
    let text: string;
    if (val?.type === 'undefined') {
      text = 'undefined';
    } else if (val?.type === 'object' && val?.value) {
      text = JSON.stringify(val.value, null, 2);
    } else {
      text = String(val?.value ?? val?.description ?? 'no result');
    }
    if (result?.exceptionDetails) {
      text = `Error: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`;
    }
    return { content: [{ type: 'text', text }] };
  }
);

server.tool(
  'browser_screenshot',
  'Take a screenshot of a tab. Returns JPEG by default (smaller for LLM context). Use format=png for pixel-perfect captures.',
  {
    tabId: tabIdSchema,
    fullPage: z.boolean().optional().describe('Capture full page (default: false, viewport only)'),
    format: z.enum(['jpeg', 'png']).optional().describe('Image format (default: jpeg)'),
    quality: z.coerce.number().optional().describe('JPEG quality 1-100 (default: 70). Ignored for PNG.'),
  },
  async ({ tabId, fullPage, format, quality }) => {
    await ensureAttached(tabId);
    const imgFormat = format || 'jpeg';
    const params: Record<string, unknown> = { format: imgFormat };
    if (imgFormat === 'jpeg') {
      params.quality = quality || 70;
    }
    if (fullPage) {
      const metrics = await cdp(tabId, 'Page.getLayoutMetrics');
      const { width, height } = metrics.contentSize;
      await cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
        width: Math.ceil(width),
        height: Math.ceil(height),
        deviceScaleFactor: 1,
        mobile: false,
      });
      params.captureBeyondViewport = true;
    }
    const result = await cdp(tabId, 'Page.captureScreenshot', params);
    if (fullPage) {
      await cdp(tabId, 'Emulation.clearDeviceMetricsOverride');
    }
    const mimeType = imgFormat === 'png' ? 'image/png' : 'image/jpeg';
    return {
      content: [{ type: 'image', data: result.data, mimeType }],
    };
  }
);

server.tool(
  'browser_click',
  'Click an element on the page by CSS selector. Use count > 1 to click multiple times with realistic delays (useful for increment/decrement buttons).',
  {
    tabId: tabIdSchema,
    selector: z.string().describe('CSS selector of element to click'),
    count: z.coerce.number().optional().describe('Number of times to click (default: 1). Each click has a ~150ms delay for framework state updates.'),
  },
  async ({ tabId, selector, count }) => {
    await ensureAttached(tabId);
    const n = count || 1;

    // First click - also verifies element exists
    const result = await cdp(tabId, 'Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'Element not found: ${selector.replace(/'/g, "\\'")}' };
        el.click();
        return { clicked: true, tag: el.tagName, text: el.textContent?.slice(0, 100) };
      })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    const val = result?.result?.value;
    if (val?.error) return { content: [{ type: 'text', text: val.error }] };

    // Remaining clicks with delays for React/Vue state updates
    for (let i = 1; i < n; i++) {
      await new Promise(r => setTimeout(r, 150));
      await cdp(tabId, 'Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(selector)})?.click()`,
      });
    }

    const label = n > 1 ? `Clicked <${val?.tag}> "${val?.text?.trim()}" ${n} times` : `Clicked <${val?.tag}> "${val?.text?.trim()}"`;
    return { content: [{ type: 'text', text: label }] };
  }
);

server.tool(
  'browser_type',
  'Type text into a focused element or a specific input by selector. For simple inputs only. For React/Vue controlled inputs, use browser_fill instead.',
  {
    tabId: tabIdSchema,
    text: z.string().describe('Text to type'),
    selector: z.string().optional().describe('CSS selector to focus first (optional)'),
    clear: z.boolean().optional().describe('Clear the field before typing (default: false)'),
  },
  async ({ tabId, text, selector, clear }) => {
    await ensureAttached(tabId);
    if (selector) {
      await cdp(tabId, 'Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(selector)})?.focus()`,
      });
    }
    if (clear) {
      await cdp(tabId, 'Runtime.evaluate', {
        expression: `document.activeElement.value = ''`,
      });
    }
    await cdp(tabId, 'Input.insertText', { text });
    return { content: [{ type: 'text', text: `Typed "${text}"${selector ? ` into ${selector}` : ''}` }] };
  }
);

server.tool(
  'browser_fill',
  'Set a value on an input element in a way that works with React, Vue, and other frameworks. Uses the native value setter + synthetic events to properly update framework state. Preferred over browser_type for form inputs, quantity fields, and any controlled component.',
  {
    tabId: tabIdSchema,
    selector: z.string().describe('CSS selector of the input element'),
    value: z.string().describe('Value to set'),
  },
  async ({ tabId, selector, value }) => {
    await ensureAttached(tabId);
    const result = await cdp(tabId, 'Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'Element not found: ${selector.replace(/'/g, "\\'")}' };

        // Focus the element
        el.focus();
        el.dispatchEvent(new Event('focus', { bubbles: true }));

        // Use native setter to bypass React's synthetic event system
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, 'value'
        )?.set || Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype, 'value'
        )?.set || Object.getOwnPropertyDescriptor(
          window.HTMLSelectElement.prototype, 'value'
        )?.set;

        if (nativeSetter) {
          nativeSetter.call(el, ${JSON.stringify(value)});
        } else {
          el.value = ${JSON.stringify(value)};
        }

        // Dispatch events that React/Vue/Angular listen to
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));

        // React 16+ uses a different internal event tracking mechanism
        // Trigger the input event with InputEvent for maximum compatibility
        try {
          el.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: ${JSON.stringify(value)},
          }));
        } catch (e) {
          // InputEvent not supported in older browsers, Event fallback above covers it
        }

        // Blur to trigger validation
        el.dispatchEvent(new Event('blur', { bubbles: true }));

        return { filled: true, tag: el.tagName, type: el.type || '', newValue: el.value };
      })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    const val = result?.result?.value;
    if (val?.error) return { content: [{ type: 'text', text: val.error }] };
    return { content: [{ type: 'text', text: `Set <${val?.tag} type="${val?.type}"> to "${val?.newValue}"` }] };
  }
);

server.tool(
  'browser_get_text',
  'Get the visible text content of the page or a specific element.',
  {
    tabId: tabIdSchema,
    selector: z.string().optional().describe('CSS selector (default: body)'),
  },
  async ({ tabId, selector }) => {
    await ensureAttached(tabId);
    const sel = selector || 'body';
    const result = await cdp(tabId, 'Runtime.evaluate', {
      expression: `document.querySelector(${JSON.stringify(sel)})?.innerText?.slice(0, 10000) || 'Element not found'`,
      returnByValue: true,
    });
    return { content: [{ type: 'text', text: result?.result?.value || 'No text found' }] };
  }
);

server.tool(
  'browser_get_html',
  'Get the HTML of the page or a specific element.',
  {
    tabId: tabIdSchema,
    selector: z.string().optional().describe('CSS selector (default: body)'),
    outer: z.boolean().optional().describe('Use outerHTML instead of innerHTML (default: false)'),
  },
  async ({ tabId, selector, outer }) => {
    await ensureAttached(tabId);
    const sel = selector || 'body';
    const prop = outer ? 'outerHTML' : 'innerHTML';
    const result = await cdp(tabId, 'Runtime.evaluate', {
      expression: `document.querySelector(${JSON.stringify(sel)})?.${prop}?.slice(0, 20000) || 'Element not found'`,
      returnByValue: true,
    });
    return { content: [{ type: 'text', text: result?.result?.value || 'No HTML found' }] };
  }
);

server.tool(
  'browser_press_key',
  'Press a keyboard key (Enter, Tab, Escape, ArrowDown, etc).',
  {
    tabId: tabIdSchema,
    key: z.string().describe('Key to press (e.g. Enter, Tab, Escape, ArrowDown, Backspace)'),
  },
  async ({ tabId, key }) => {
    await ensureAttached(tabId);
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key });
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key });
    return { content: [{ type: 'text', text: `Pressed ${key}` }] };
  }
);

server.tool(
  'browser_scroll',
  'Scroll the page up or down.',
  {
    tabId: tabIdSchema,
    direction: z.enum(['up', 'down']).describe('Scroll direction'),
    amount: z.number().optional().describe('Pixels to scroll (default: 500)'),
  },
  async ({ tabId, direction, amount }) => {
    await ensureAttached(tabId);
    const px = amount || 500;
    const delta = direction === 'down' ? px : -px;
    await cdp(tabId, 'Runtime.evaluate', {
      expression: `window.scrollBy(0, ${delta})`,
    });
    return { content: [{ type: 'text', text: `Scrolled ${direction} ${px}px` }] };
  }
);

server.tool(
  'browser_wait',
  'Wait for a selector to appear on the page.',
  {
    tabId: tabIdSchema,
    selector: z.string().describe('CSS selector to wait for'),
    timeout: z.number().optional().describe('Max wait in ms (default: 5000)'),
  },
  async ({ tabId, selector, timeout }) => {
    await ensureAttached(tabId);
    const maxWait = timeout || 5000;
    const result = await cdp(tabId, 'Runtime.evaluate', {
      expression: `new Promise((resolve) => {
        if (document.querySelector(${JSON.stringify(selector)})) return resolve(true);
        const observer = new MutationObserver(() => {
          if (document.querySelector(${JSON.stringify(selector)})) {
            observer.disconnect();
            resolve(true);
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => { observer.disconnect(); resolve(false); }, ${maxWait});
      })`,
      returnByValue: true,
      awaitPromise: true,
    });
    const found = result?.result?.value;
    return { content: [{ type: 'text', text: found ? `Found ${selector}` : `Timeout: ${selector} not found after ${maxWait}ms` }] };
  }
);

server.tool(
  'browser_cookies',
  'Get cookies for the current page.',
  { tabId: tabIdSchema },
  async ({ tabId }) => {
    await ensureAttached(tabId);
    const result = await cdp(tabId, 'Network.getCookies');
    const cookies = result?.cookies || [];
    const text = cookies.map((c: any) => `${c.name}=${c.value} (${c.domain})`).join('\n');
    return { content: [{ type: 'text', text: text || 'No cookies' }] };
  }
);

server.tool(
  'browser_extension_health',
  'Check if the Chrome extension is healthy and responding. Returns extension version, uptime, and state.',
  {},
  async () => {
    try {
      await ensureConnected();
      const result = await Promise.race([
        send({ type: 'ext:health' }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Extension health check timeout (5s)')), 5000)
        ),
      ]);
      return {
        content: [{
          type: 'text',
          text: `Extension alive: ${result.alive}\nVersion: ${result.version}\nUptime: ${Math.round(result.uptime / 1000)}s\nAttached tabs: ${result.attachedTabs}\nWebSocket open: ${result.wsOpen}`,
        }],
      };
    } catch (e: any) {
      return { content: [{ type: 'text', text: `Extension not responding: ${e.message}\nTry reloading the extension from chrome://extensions` }] };
    }
  }
);

server.tool(
  'browser_reload_extension',
  'Force reload the Chrome extension to pick up code changes from disk. The extension will disconnect and reconnect.',
  {},
  async () => {
    try {
      await ensureConnected();
      await send({ type: 'ext:reload' });
      // Wait for reconnection
      await new Promise(r => setTimeout(r, 3000));
      return {
        content: [{
          type: 'text',
          text: 'Extension reload triggered. Waiting for reconnection...',
        }],
      };
    } catch (e: any) {
      return { content: [{ type: 'text', text: `Failed to reload extension: ${e.message}` }] };
    }
  }
);

// --- Start ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  console.error('MCP server error:', e);
  process.exit(1);
});
