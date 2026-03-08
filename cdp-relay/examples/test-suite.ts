/**
 * Comprehensive test suite for CDP Relay.
 * Usage: npx tsx examples/test-suite.ts <token>
 */

import WebSocket from 'ws';

const RELAY_URL = process.env.CDP_RELAY_URL || 'ws://127.0.0.1:18892/ws';
const TOKEN = process.argv[2];

if (!TOKEN) {
  console.error('Usage: npx tsx examples/test-suite.ts <token>');
  process.exit(1);
}

let msgId = 0;
const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let passed = 0;
let failed = 0;

function nextId(): string { return `t-${++msgId}`; }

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
    }, 15_000);
  });
}

function test(name: string, fn: () => Promise<void>): Promise<void> {
  return fn().then(() => {
    console.log(`  PASS  ${name}`);
    passed++;
  }).catch((e) => {
    console.log(`  FAIL  ${name}: ${e.message}`);
    failed++;
  });
}

function assert(condition: boolean, msg: string) {
  if (!condition) throw new Error(msg);
}

async function main() {
  const ws = new WebSocket(`${RELAY_URL}?role=client`);
  const events: any[] = [];

  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'auth:challenge') {
        ws.send(JSON.stringify({ type: 'auth:response', token: TOKEN, role: 'client' }));
      } else if (msg.type === 'auth:result') {
        if (msg.success) resolve();
        else reject(new Error('Auth failed: ' + msg.error));
      } else if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
      } else if (msg.type === 'cdp:event') {
        events.push(msg);
      } else if (msg.type === 'error' && msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        p.reject(new Error(`${msg.code}: ${msg.message}`));
      } else if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        p.resolve(msg);
      }
    });
  });

  console.log('\n=== CDP Relay Test Suite ===\n');

  // --- Auth & Connection ---
  await test('authenticated as client', async () => {
    // Already authenticated if we got here
  });

  // --- Tab Operations ---
  let tabs: any[];
  await test('tabs:list returns tabs', async () => {
    const resp = await request(ws, { type: 'tabs:list' });
    tabs = resp.tabs;
    assert(Array.isArray(tabs), 'tabs should be an array');
    assert(tabs.length > 0, 'should have at least one tab');
  });

  await test('tab entries have required fields', async () => {
    const tab = tabs[0];
    assert(typeof tab.tabId === 'number', 'tabId should be a number');
    assert(typeof tab.title === 'string', 'title should be a string');
    assert(typeof tab.url === 'string', 'url should be a string');
    assert(typeof tab.attached === 'boolean', 'attached should be a boolean');
  });

  // Find a non-chrome tab
  const target = tabs.find((t: any) => t.url.startsWith('http')) || tabs[0];
  console.log(`\n  Target: [${target.tabId}] ${target.title}\n`);

  // --- Attach ---
  await test('tab:attach succeeds', async () => {
    const resp = await request(ws, { type: 'tab:attach', tabId: target.tabId });
    assert(resp.success === true, 'attach should succeed');
  });

  await test('tab:attach is idempotent (re-attach same tab)', async () => {
    const resp = await request(ws, { type: 'tab:attach', tabId: target.tabId });
    assert(resp.success === true, 'second attach should also succeed');
  });

  await test('tabs:list shows tab as attached', async () => {
    const resp = await request(ws, { type: 'tabs:list' });
    const t = resp.tabs.find((t: any) => t.tabId === target.tabId);
    assert(t.attached === true, 'tab should be marked attached');
  });

  // --- CDP Commands ---
  await test('Runtime.evaluate - string expression', async () => {
    const resp = await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'Runtime.evaluate',
      params: { expression: '"hello from relay"' },
    });
    assert(resp.result?.result?.value === 'hello from relay', 'should return string value');
  });

  await test('Runtime.evaluate - numeric expression', async () => {
    const resp = await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'Runtime.evaluate',
      params: { expression: '2 + 2' },
    });
    assert(resp.result?.result?.value === 4, 'should return 4');
  });

  await test('Runtime.evaluate - object expression', async () => {
    const resp = await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'Runtime.evaluate',
      params: { expression: 'JSON.stringify({ a: 1, b: "two" })', returnByValue: true },
    });
    const val = JSON.parse(resp.result?.result?.value);
    assert(val.a === 1 && val.b === 'two', 'should return parsed object');
  });

  await test('DOM.getDocument returns root', async () => {
    const resp = await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'DOM.getDocument',
      params: { depth: 1 },
    });
    assert(resp.result?.root?.nodeName === '#document', 'should be #document');
    assert(resp.result?.root?.childNodeCount >= 1, 'should have children');
  });

  await test('Page.getNavigationHistory', async () => {
    const resp = await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'Page.getNavigationHistory',
    });
    assert(typeof resp.result?.currentIndex === 'number', 'should have currentIndex');
    assert(Array.isArray(resp.result?.entries), 'should have entries array');
  });

  await test('Browser.getVersion', async () => {
    const resp = await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'Browser.getVersion',
    });
    assert(typeof resp.result?.product === 'string', 'should have product string');
    assert(resp.result.product.includes('Chrome'), 'product should contain Chrome');
  });

  await test('Runtime.evaluate - DOM query', async () => {
    const resp = await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'Runtime.evaluate',
      params: { expression: 'document.querySelectorAll("*").length' },
    });
    assert(typeof resp.result?.result?.value === 'number', 'should return element count');
    assert(resp.result.result.value > 0, 'should have elements');
  });

  // --- Error handling ---
  await test('cdp:command on unattached tab returns error', async () => {
    const fakeTabId = 999999;
    const resp = await request(ws, {
      type: 'cdp:command', tabId: fakeTabId,
      method: 'Runtime.evaluate',
      params: { expression: '1' },
    });
    assert(resp.error !== undefined, 'should return error for unattached tab');
  });

  await test('invalid CDP method returns error', async () => {
    const resp = await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'Nonexistent.method',
    });
    assert(resp.error !== undefined, 'should return error for invalid method');
  });

  // --- CDP Events (subscribe to Network) ---
  await test('cdp:subscribe to Network domain', async () => {
    const resp = await request(ws, {
      type: 'cdp:subscribe', tabId: target.tabId, domain: 'Network',
    });
    assert(resp.success === true, 'subscribe should succeed');
  });

  // Trigger a network request to test event forwarding
  await test('network events received after subscribe', async () => {
    events.length = 0;
    await request(ws, {
      type: 'cdp:command', tabId: target.tabId,
      method: 'Runtime.evaluate',
      params: { expression: 'fetch("/favicon.ico").catch(() => {})' },
    });
    // Wait a moment for events
    await new Promise(r => setTimeout(r, 2000));
    const networkEvents = events.filter(e => e.method.startsWith('Network.'));
    assert(networkEvents.length > 0, `should have received network events, got ${networkEvents.length}`);
  });

  // --- Detach ---
  await test('tab:detach succeeds', async () => {
    const resp = await request(ws, { type: 'tab:detach', tabId: target.tabId });
    assert(resp.success === true, 'detach should succeed');
  });

  await test('tab:detach is idempotent', async () => {
    const resp = await request(ws, { type: 'tab:detach', tabId: target.tabId });
    assert(resp.success === true, 'second detach should also succeed');
  });

  await test('tabs:list shows tab as detached', async () => {
    const resp = await request(ws, { type: 'tabs:list' });
    const t = resp.tabs.find((t: any) => t.tabId === target.tabId);
    assert(t.attached === false, 'tab should be marked detached');
  });

  // --- Heartbeat ---
  await test('ping/pong works', async () => {
    const resp = await new Promise<any>((resolve) => {
      const id = 'ping-test';
      const handler = (data: any) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'pong' && msg.ts === 12345) {
          ws.off('message', handler);
          resolve(msg);
        }
      };
      ws.on('message', handler);
      ws.send(JSON.stringify({ type: 'ping', ts: 12345 }));
      setTimeout(() => resolve(null), 5000);
    });
    assert(resp !== null, 'should receive pong');
    assert(resp.ts === 12345, 'pong should echo timestamp');
  });

  // --- Summary ---
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  ws.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('Fatal:', e.message);
  process.exit(1);
});
