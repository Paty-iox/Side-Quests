import WebSocket from 'ws';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

const TOKEN_FILE = join(__dirname, '..', 'server', 'data', 'token.txt');
if (!existsSync(TOKEN_FILE)) {
  console.error('Token file not found. Start the relay server first: run "npm run dev" from the cdp-relay folder.');
  process.exit(1);
}
const TOKEN = readFileSync(TOKEN_FILE, 'utf-8').trim();
const ws = new WebSocket('ws://127.0.0.1:18892/ws?role=client');

let msgId = 0;
const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

function nextId() { return 't-' + (++msgId); }

function send(msg: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = nextId();
    msg.id = id;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Timeout (8s)')); }, 8000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify(msg));
  });
}

ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.type === 'auth:challenge') { ws.send(JSON.stringify({ type: 'auth:response', token: TOKEN, role: 'client' })); return; }
  if (msg.type === 'auth:result' && msg.success) { run(); return; }
  if (msg.type === 'ping') { ws.send(JSON.stringify({ type: 'pong', ts: msg.ts })); return; }
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id)!;
    clearTimeout(p.timer);
    pending.delete(msg.id);
    p.resolve(msg);
  }
});

let relayTabCreateWorks: boolean | null = null;

async function openTab(url: string): Promise<number | null> {
  const startTime = Date.now();

  // Strategy 1: tab:create (5s timeout, skip if known broken)
  if (relayTabCreateWorks !== false) {
    try {
      const result = await Promise.race([
        send({ type: 'tab:create', url }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('tab:create timeout')), 5000)),
      ]);
      if (result.success) {
        relayTabCreateWorks = true;
        console.log(`  ✓ Strategy 1 (tab:create) - ${Date.now() - startTime}ms`);
        return result.tabId;
      }
    } catch {
      relayTabCreateWorks = false;
      console.log(`  ⚠ Strategy 1 failed (will skip for remaining tabs) - ${Date.now() - startTime}ms`);
    }
  } else {
    console.log('  ⏩ Skipping Strategy 1 (known broken)');
  }

  // Strategy 2: Target.createTarget via CDP
  try {
    const tabs = await send({ type: 'tabs:list' });
    const attached = tabs.tabs.find((t: any) => t.attached);
    if (attached) {
      const before = new Set(tabs.tabs.map((t: any) => t.tabId));
      const r = await send({
        type: 'cdp:command', tabId: attached.tabId,
        method: 'Target.createTarget',
        params: { url: url || 'about:blank' }
      });
      if (r.result?.targetId) {
        await new Promise(r => setTimeout(r, 1000));
        const newTabs = await send({ type: 'tabs:list' });
        const newTab = newTabs.tabs.find((t: any) => !before.has(t.tabId));
        if (newTab) {
          await send({ type: 'tab:attach', tabId: newTab.tabId });
          console.log(`  ✓ Strategy 2 (Target.createTarget) - ${Date.now() - startTime}ms → tab [${newTab.tabId}]`);
          return newTab.tabId;
        }
      }
    }
  } catch (e: any) {
    console.log(`  Strategy 2 error: ${e.message}`);
  }

  console.log('  ✗ All strategies failed');
  return null;
}

async function run() {
  console.log('=== Testing multi-tab creation (simulating real MCP usage) ===\n');

  console.log('Tab 1: Amazon');
  const t1 = await openTab('https://www.amazon.com.au');

  console.log('Tab 2: eBay');
  const t2 = await openTab('https://www.ebay.com.au');

  console.log('Tab 3: Google Shopping');
  const t3 = await openTab('https://shopping.google.com');

  console.log('\n--- Final tab state ---');
  const tabs = await send({ type: 'tabs:list' });
  for (const t of tabs.tabs) {
    if (!t.url.startsWith('chrome://') && !t.url.startsWith('chrome-extension://')) {
      console.log(`  [${t.tabId}] ${t.attached ? '[ATTACHED] ' : ''}${t.url.slice(0, 80)}`);
    }
  }

  const results = [t1, t2, t3];
  console.log(`\n✅ Created ${results.filter(Boolean).length}/3 tabs successfully`);

  process.exit(0);
}

ws.on('error', (e: Error) => { console.error('Error:', e.message); process.exit(1); });
