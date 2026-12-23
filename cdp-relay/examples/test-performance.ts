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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Timeout (15s)')); }, 15000);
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

async function time<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  const result = await fn();
  console.log(`  ${label}: ${Date.now() - start}ms`);
  return result;
}

async function run() {
  console.log('=== CDP Relay Performance Benchmark ===\n');

  // 1. Extension health check
  console.log('--- 1. Extension Health ---');
  const health = await time('ext:health', () => send({ type: 'ext:health' }));
  console.log(`    alive=${health.alive} version=${health.version} uptime=${Math.round(health.uptime / 1000)}s attached=${health.attachedTabs}\n`);

  // 2. Tab operations
  console.log('--- 2. Tab Operations ---');
  await time('tabs:list', () => send({ type: 'tabs:list' }));
  const tab = await time('tab:create (blank)', () => send({ type: 'tab:create' }));
  const tabId = tab.tabId;
  await time('tab:create (URL)', () => send({ type: 'tab:create', url: 'https://example.com' }));
  // Wait for auto-attach
  await new Promise(r => setTimeout(r, 1000));
  console.log('');

  // 3. Navigation
  console.log('--- 3. Navigation ---');
  await time('tab:attach', () => send({ type: 'tab:attach', tabId }));
  await time('Page.navigate', () => send({ type: 'cdp:command', tabId, method: 'Page.navigate', params: { url: 'https://example.com' } }));
  await new Promise(r => setTimeout(r, 1500)); // Wait for load
  console.log('');

  // 4. CDP Command Performance (burst)
  console.log('--- 4. CDP Commands (sequential) ---');
  await time('Runtime.evaluate (simple)', () =>
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: '1+1', returnByValue: true } }));
  await time('Runtime.evaluate (DOM query)', () =>
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } }));
  await time('Runtime.evaluate (complex)', () =>
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: 'document.body.innerText.slice(0, 500)', returnByValue: true } }));
  await time('DOM.getDocument', () =>
    send({ type: 'cdp:command', tabId, method: 'DOM.getDocument', params: {} }));
  console.log('');

  // 5. Parallel CDP commands
  console.log('--- 5. CDP Commands (parallel x5) ---');
  const parallelStart = Date.now();
  await Promise.all([
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: '1', returnByValue: true } }),
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: '2', returnByValue: true } }),
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: '3', returnByValue: true } }),
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: '4', returnByValue: true } }),
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: '5', returnByValue: true } }),
  ]);
  console.log(`  5x parallel Runtime.evaluate: ${Date.now() - parallelStart}ms\n`);

  // 6. Screenshot (navigate to a real page first for meaningful sizes)
  console.log('--- 6. Screenshot ---');
  await send({ type: 'cdp:command', tabId, method: 'Page.enable', params: {} });
  await send({ type: 'cdp:command', tabId, method: 'Page.navigate', params: { url: 'https://example.com' } });
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 200));
    try {
      const r = await send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: 'document.readyState', returnByValue: true } });
      if (r.result?.result?.value === 'complete') break;
    } catch {}
  }

  const pngResult = await time('PNG screenshot', () =>
    send({ type: 'cdp:command', tabId, method: 'Page.captureScreenshot', params: { format: 'png' } }));
  const pngSize = pngResult.result?.data ? Math.round(pngResult.result.data.length * 0.75 / 1024) : 0;
  console.log(`    PNG size: ~${pngSize}KB`);

  const jpeg70Result = await time('JPEG q70 screenshot', () =>
    send({ type: 'cdp:command', tabId, method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 70 } }));
  const jpeg70Size = jpeg70Result.result?.data ? Math.round(jpeg70Result.result.data.length * 0.75 / 1024) : 0;
  console.log(`    JPEG q70 size: ~${jpeg70Size}KB`);

  const jpeg40Result = await time('JPEG q40 screenshot', () =>
    send({ type: 'cdp:command', tabId, method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 40 } }));
  const jpeg40Size = jpeg40Result.result?.data ? Math.round(jpeg40Result.result.data.length * 0.75 / 1024) : 0;
  console.log(`    JPEG q40 size: ~${jpeg40Size}KB`);

  if (pngSize > 0) {
    console.log(`    Savings: JPEG q70 is ${Math.round((1 - jpeg70Size / pngSize) * 100)}% smaller than PNG`);
  }
  console.log('');

  // 7. Input simulation
  console.log('--- 7. Input Simulation ---');
  // Navigate to a page with an input
  await send({ type: 'cdp:command', tabId, method: 'Page.navigate', params: { url: 'https://www.google.com' } });
  await new Promise(r => setTimeout(r, 2000));

  await time('Input.dispatchKeyEvent (keyDown)', () =>
    send({ type: 'cdp:command', tabId, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' } }));
  await time('Runtime.evaluate (click sim)', () =>
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: {
      expression: `document.querySelector('textarea[name="q"], input[name="q"]')?.click(); true`,
      returnByValue: true
    } }));
  await time('Runtime.evaluate (fill input)', () =>
    send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: {
      expression: `(() => {
        const el = document.querySelector('textarea[name="q"], input[name="q"]');
        if (!el) return false;
        const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
          || Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (nativeSetter) nativeSetter.call(el, 'test search');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
      returnByValue: true
    } }));
  console.log('');

  // 8. Realistic MCP Workflow (navigate → smart wait → extract)
  console.log('--- 8. Realistic MCP Workflow (navigate → wait → extract) ---');
  const workflowStart = Date.now();
  await send({ type: 'cdp:command', tabId, method: 'Page.enable', params: {} });
  await send({ type: 'cdp:command', tabId, method: 'Page.navigate', params: { url: 'https://httpbin.org/html' } });
  // Smart poll with backoff (same pattern as new browser_navigate)
  let loaded = false;
  let delay = 100;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, delay));
    try {
      const r = await send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: 'document.readyState', returnByValue: true } });
      if (r.result?.result?.value === 'complete' || r.result?.result?.value === 'interactive') { loaded = true; break; }
    } catch {
      // Context destroyed during navigation, keep trying
    }
    delay = Math.min(delay * 1.5, 500);
  }
  const loadTime = Date.now() - workflowStart;
  let titleVal = 'unknown';
  let textVal = 'unknown';
  try {
    const title = await send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: 'document.title', returnByValue: true } });
    titleVal = title.result?.result?.value || 'unknown';
    const text = await send({ type: 'cdp:command', tabId, method: 'Runtime.evaluate', params: { expression: 'document.body?.innerText?.slice(0, 100) || ""', returnByValue: true } });
    textVal = text.result?.result?.value?.slice(0, 50) || 'unknown';
  } catch {}
  console.log(`  Navigate + wait + extract: ${loadTime}ms (loaded=${loaded})`);
  console.log(`    title="${titleVal}" text="${textVal}..."\n`);

  // Summary
  console.log('=== DONE ===');
  process.exit(0);
}

ws.on('error', (e: Error) => { console.error('Error:', e.message); process.exit(1); });
