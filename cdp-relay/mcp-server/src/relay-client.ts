import WebSocket from 'ws';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { spawn, execFileSync } from 'child_process';

const RELAY_URL = process.env.CDP_RELAY_URL || `ws://127.0.0.1:${process.env.CDP_RELAY_PORT || '18892'}/ws`;
const HEALTH_URL = new URL('/health', RELAY_URL.replace(/^ws/, 'http')).href;
const PROJECT_DIR = join(import.meta.dirname, '..', '..');
const TOKEN_FILE = join(PROJECT_DIR, 'server', 'data', 'token.txt');

type PendingReq = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

let ws: WebSocket | null = null;
let authenticated = false;
let msgId = 0;
const pending = new Map<string, PendingReq>();
const eventListeners: ((event: any) => void)[] = [];

function nextId(): string { return `mcp-${++msgId}`; }

function getToken(): string {
  if (!existsSync(TOKEN_FILE)) {
    throw new Error('Token file not found. Start the relay server first: cd ' + PROJECT_DIR + ' && npm run dev');
  }
  return readFileSync(TOKEN_FILE, 'utf-8').trim();
}

function isServerRunning(): boolean {
  try {
    execFileSync('curl', ['-s', '-o', '/dev/null', HEALTH_URL], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

function startServer(): void {
  const child = spawn('npm', ['run', 'dev'], {
    cwd: PROJECT_DIR,
    env: { ...process.env, CDP_RELAY_PORT: new URL(RELAY_URL).port },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

async function waitForServer(maxWaitMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (isServerRunning()) return;
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('Relay server did not start in time');
}

export async function ensureConnected(): Promise<void> {
  if (ws && ws.readyState === WebSocket.OPEN && authenticated) return;

  // Start server if not running
  if (!isServerRunning()) {
    startServer();
    await waitForServer();
  }

  const token = getToken();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Connection timeout')), 10_000);

    ws = new WebSocket(`${RELAY_URL}?role=client`);

    ws.on('error', (e) => {
      clearTimeout(timeout);
      reject(e);
    });

    ws.on('close', () => {
      authenticated = false;
      ws = null;
      // Fail all pending
      for (const [id, p] of pending) {
        clearTimeout(p.timer);
        p.reject(new Error('Connection closed'));
        pending.delete(id);
      }
    });

    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());

      switch (msg.type) {
        case 'auth:challenge':
          ws!.send(JSON.stringify({ type: 'auth:response', token, role: 'client' }));
          break;

        case 'auth:result':
          clearTimeout(timeout);
          if (msg.success) {
            authenticated = true;
            resolve();
          } else {
            reject(new Error('Auth failed: ' + msg.error));
          }
          break;

        case 'ping':
          ws!.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
          break;

        case 'cdp:event':
          for (const fn of eventListeners) fn(msg);
          break;

        case 'error':
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            clearTimeout(p.timer);
            pending.delete(msg.id);
            p.reject(new Error(`${msg.code}: ${msg.message}`));
          }
          break;

        default:
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            clearTimeout(p.timer);
            pending.delete(msg.id);
            p.resolve(msg);
          }
      }
    });
  });
}

export function send(msg: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected'));
      return;
    }
    const id = nextId();
    msg.id = id;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Request timeout (30s)'));
    }, 30_000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify(msg));
  });
}

export function onEvent(fn: (event: any) => void): void {
  eventListeners.push(fn);
}

export async function listTabs(): Promise<any[]> {
  await ensureConnected();
  const resp = await send({ type: 'tabs:list' });
  return resp.tabs || [];
}

export async function attachTab(tabId: number): Promise<void> {
  await ensureConnected();
  const resp = await send({ type: 'tab:attach', tabId });
  if (!resp.success) throw new Error(resp.error || 'Attach failed');
}

export async function detachTab(tabId: number): Promise<void> {
  await ensureConnected();
  await send({ type: 'tab:detach', tabId });
}

export async function createTab(url?: string): Promise<{ tabId: number; title: string; url: string }> {
  await ensureConnected();
  const resp = await send({ type: 'tab:create', url });
  if (!resp.success) throw new Error(resp.error || 'Create tab failed');
  return { tabId: resp.tabId, title: resp.title, url: resp.url };
}

export async function cdp(tabId: number, method: string, params?: Record<string, unknown>): Promise<any> {
  await ensureConnected();
  const resp = await send({ type: 'cdp:command', tabId, method, params });
  if (resp.error) throw new Error(`CDP error: ${resp.error.message}`);
  return resp.result;
}
