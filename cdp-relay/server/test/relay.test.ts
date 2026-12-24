import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { loadOrCreateToken } from '../src/auth.js';
import { handleNewConnection } from '../src/relay.js';

class Peer {
  private readonly received: any[] = [];
  private wake = () => {};

  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      this.received.push(JSON.parse(data.toString()));
      this.wake();
    });
  }

  send(msg: object) {
    this.ws.send(JSON.stringify(msg));
  }

  async next(): Promise<any> {
    while (this.received.length === 0) await new Promise<void>((resolve) => { this.wake = resolve; });
    return this.received.shift();
  }
}

let server: WebSocketServer;
let provider: Peer;
let first: Peer;
let second: Peer;

async function connect(role: 'provider' | 'client'): Promise<Peer> {
  const peer = new Peer(new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`));
  assert.equal((await peer.next()).type, 'auth:challenge');
  peer.send({ type: 'auth:response', token: loadOrCreateToken(), role });
  assert.equal((await peer.next()).success, true);
  return peer;
}

before(async () => {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  server.on('connection', (ws) => handleNewConnection(ws, null));
  await once(server, 'listening');
});

beforeEach(async () => {
  for (const ws of server.clients) ws.terminate();
  provider = await connect('provider');
  first = await connect('client');
  second = await connect('client');
});

after(() => {
  for (const ws of server.clients) ws.terminate();
  server.close();
});

test('two clients that use the same id each get their own answer', { timeout: 5000 }, async () => {
  first.send({ type: 'cdp:command', id: 'mcp-1', tabId: 1, method: 'Page.enable' });
  const forFirst = await provider.next();
  second.send({ type: 'tab:attach', id: 'mcp-1', tabId: 2 });
  const forSecond = await provider.next();

  provider.send({ type: 'tab:attach:response', id: forSecond.id, tabId: 2, success: true });
  provider.send({ type: 'cdp:response', id: forFirst.id, tabId: 1, result: 'first' });

  assert.deepEqual(await first.next(), { type: 'cdp:response', id: 'mcp-1', tabId: 1, result: 'first' });
  assert.deepEqual(await second.next(), { type: 'tab:attach:response', id: 'mcp-1', tabId: 2, success: true });
});

test('the answer to a subscription does not reach a client that waits under the same id', { timeout: 5000 }, async () => {
  first.send({ type: 'cdp:command', id: 'mcp-1', tabId: 1, method: 'Runtime.evaluate' });
  const command = await provider.next();
  second.send({ type: 'cdp:subscribe', id: 'mcp-1', tabId: 2, domain: 'Page' });
  const enable = await provider.next();
  assert.equal(enable.method, 'Page.enable');

  provider.send({ type: 'cdp:response', id: enable.id, tabId: 2, result: 'enabled' });
  provider.send({ type: 'cdp:response', id: command.id, tabId: 1, result: 'evaluated' });

  assert.equal((await first.next()).result, 'evaluated');
  assert.deepEqual(await second.next(), { type: 'cdp:subscribe:response', id: 'mcp-1', success: true });
});

test('every waiting client hears under its own id that the provider is gone', { timeout: 5000 }, async () => {
  first.send({ type: 'tabs:list', id: 'mcp-1' });
  await provider.next();
  second.send({ type: 'tabs:list', id: 'mcp-1' });
  await provider.next();

  provider.ws.close();

  for (const client of [first, second]) {
    assert.equal((await client.next()).id, undefined); // The notice that goes to everybody
    const failed = await client.next();
    assert.equal(failed.id, 'mcp-1');
    assert.equal(failed.code, 'PROVIDER_OFFLINE');
  }
});
