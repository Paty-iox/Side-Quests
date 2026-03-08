/**
 * Example CDP Relay client.
 *
 * Usage:
 *   npx tsx examples/client-node.ts <token>
 *
 * Connects to the relay, authenticates, lists tabs, attaches to the first tab,
 * then runs Runtime.evaluate to get the page title.
 */

import WebSocket from 'ws';

const RELAY_URL = process.env.CDP_RELAY_URL || 'ws://127.0.0.1:18892/ws';
const TOKEN = process.argv[2];

if (!TOKEN) {
  console.error('Usage: npx tsx examples/client-node.ts <token>');
  process.exit(1);
}

let msgId = 0;
function nextId(): string {
  return `msg-${++msgId}`;
}

// Pending request resolvers
const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();

function request(ws: WebSocket, msg: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = nextId();
    msg.id = id;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify(msg));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('Timeout'));
      }
    }, 30_000);
  });
}

async function main() {
  const ws = new WebSocket(`${RELAY_URL}?role=client`);

  ws.on('error', (e) => {
    console.error('Connection error:', e.message);
    process.exit(1);
  });

  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());

    switch (msg.type) {
      case 'auth:challenge':
        // Respond with token
        ws.send(JSON.stringify({ type: 'auth:response', token: TOKEN, role: 'client' }));
        break;

      case 'auth:result':
        if (msg.success) {
          console.log('Authenticated. Session:', msg.sessionId);
          runDemo(ws);
        } else {
          console.error('Auth failed:', msg.error);
          ws.close();
        }
        break;

      case 'ping':
        ws.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
        break;

      case 'cdp:event':
        console.log(`[CDP Event] ${msg.method}`, msg.params ? JSON.stringify(msg.params).slice(0, 200) : '');
        break;

      case 'error':
        console.error(`[Error] ${msg.code}: ${msg.message}`);
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          p.reject(new Error(`${msg.code}: ${msg.message}`));
        }
        break;

      default:
        // Route responses to pending requests
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          p.resolve(msg);
        }
    }
  });

  ws.on('close', () => {
    console.log('Disconnected');
    process.exit(0);
  });
}

async function runDemo(ws: WebSocket) {
  try {
    // List tabs
    console.log('\n--- Listing tabs ---');
    const tabsResp = await request(ws, { type: 'tabs:list' });
    const tabs = tabsResp.tabs || [];
    console.log(`Found ${tabs.length} tabs:`);
    for (const tab of tabs) {
      const status = tab.attached ? ' [ATTACHED]' : '';
      console.log(`  [${tab.tabId}] ${tab.title}${status}`);
      console.log(`       ${tab.url}`);
    }

    if (tabs.length === 0) {
      console.log('No tabs available. Open a tab in Chrome first.');
      ws.close();
      return;
    }

    // Pick the first non-extension tab
    const target = tabs.find((t: any) => !t.url.startsWith('chrome://') && !t.url.startsWith('chrome-extension://')) || tabs[0];
    console.log(`\n--- Attaching to tab ${target.tabId}: ${target.title} ---`);

    const attachResp = await request(ws, { type: 'tab:attach', tabId: target.tabId });
    if (!attachResp.success) {
      console.error('Attach failed:', attachResp.error);
      ws.close();
      return;
    }
    console.log('Attached successfully');

    // Run Runtime.evaluate
    console.log('\n--- Running Runtime.evaluate ---');
    const cdpResp = await request(ws, {
      type: 'cdp:command',
      tabId: target.tabId,
      method: 'Runtime.evaluate',
      params: { expression: 'JSON.stringify({ title: document.title, url: location.href, bodyLength: document.body.innerHTML.length })' },
    });

    if (cdpResp.error) {
      console.error('CDP error:', cdpResp.error);
    } else {
      const value = JSON.parse(cdpResp.result.result.value);
      console.log('Page info:', value);
    }

    // Get DOM snapshot
    console.log('\n--- Getting DOM document ---');
    const domResp = await request(ws, {
      type: 'cdp:command',
      tabId: target.tabId,
      method: 'DOM.getDocument',
      params: { depth: 2 },
    });

    if (domResp.error) {
      console.error('DOM error:', domResp.error);
    } else {
      const root = domResp.result.root;
      console.log(`Document: <${root.nodeName}> with ${root.childNodeCount} children`);
    }

    // Detach
    console.log('\n--- Detaching ---');
    await request(ws, { type: 'tab:detach', tabId: target.tabId });
    console.log('Detached');

    ws.close();
  } catch (e: any) {
    console.error('Demo error:', e.message);
    ws.close();
  }
}

main();
