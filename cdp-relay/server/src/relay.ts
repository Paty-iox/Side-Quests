import type { WebSocket } from 'ws';
import { randomUUID } from 'crypto';
import { createConnection, send, sendError } from './connection.js';
import { generateNonce, validateToken } from './auth.js';
import type {
  Connection, RelayMessage, AuthResponse,
  CdpCommand, CdpResponse, CdpEvent, CdpSubscribe,
  TabsListRequest, TabAttachRequest, TabDetachRequest,
  TabCreateRequest, TabDetachedEvent,
} from './types.js';
import { ErrorCodes } from './types.js';
import { logger } from './logger.js';

const AUTH_TIMEOUT_MS = 10_000;
const CDP_TIMEOUT_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_DEAD_MS = 40_000;
const MAX_MESSAGE_SIZE = 1_048_576; // 1MB

let provider: Connection | null = null;
const clients = new Map<string, Connection>();

type PendingCommand = { clientId: string; messageId: string; timer: NodeJS.Timeout };

// The relay's own id -> who asked, and under which id. Clients count their ids separately, so two of them can use the same one
const pendingCommands = new Map<string, PendingCommand>();

export function handleNewConnection(ws: WebSocket, role: string | null): void {
  const conn = createConnection(ws);
  logger.info('New connection', { id: conn.id, requestedRole: role ?? 'none' });

  // Send auth challenge
  const nonce = generateNonce();
  send(conn, { type: 'auth:challenge', nonce });

  // Auth timeout
  const authTimer = setTimeout(() => {
    if (!conn.authenticated) {
      logger.warn('Auth timeout', { id: conn.id });
      sendError(conn, ErrorCodes.AUTH_FAILED, 'Authentication timeout');
      ws.close();
    }
  }, AUTH_TIMEOUT_MS);

  ws.on('message', (data) => {
    const raw = data.toString();
    if (raw.length > MAX_MESSAGE_SIZE) {
      sendError(conn, ErrorCodes.INVALID_MESSAGE, 'Message too large');
      return;
    }

    let msg: RelayMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      sendError(conn, ErrorCodes.INVALID_MESSAGE, 'Invalid JSON');
      return;
    }

    if (!conn.authenticated) {
      handleUnauthenticated(conn, msg, role, authTimer);
    } else {
      handleMessage(conn, msg);
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    handleDisconnect(conn);
  });

  ws.on('error', (err) => {
    logger.error('WebSocket error', { id: conn.id, error: err.message });
  });

  ws.on('pong', () => {
    conn.lastPong = Date.now();
  });
}

function handleUnauthenticated(conn: Connection, msg: RelayMessage, requestedRole: string | null, authTimer: NodeJS.Timeout): void {
  if (msg.type !== 'auth:response') {
    sendError(conn, ErrorCodes.AUTH_FAILED, 'Must authenticate first', msg.id, msg.type);
    return;
  }

  const authMsg = msg as AuthResponse;
  if (!validateToken(authMsg.token)) {
    send(conn, { type: 'auth:result', success: false, error: 'Invalid token' });
    conn.ws.close();
    return;
  }

  clearTimeout(authTimer);
  conn.authenticated = true;

  const role = authMsg.role || requestedRole;
  if (role === 'provider') {
    if (provider) {
      logger.warn('Replacing existing provider', { oldId: provider.id, newId: conn.id });
      sendError(provider, ErrorCodes.AUTH_FAILED, 'Replaced by new provider');
      provider.ws.close();
    }
    conn.role = 'provider';
    provider = conn;
    logger.info('Provider connected', { id: conn.id });
  } else {
    conn.role = 'client';
    clients.set(conn.id, conn);
    logger.info('Client connected', { id: conn.id });
  }

  send(conn, { type: 'auth:result', success: true, sessionId: conn.id });
}

function handleMessage(conn: Connection, msg: RelayMessage): void {
  switch (msg.type) {
    case 'ping':
      send(conn, { type: 'pong', ts: (msg as any).ts });
      conn.lastPong = Date.now();
      break;

    case 'pong':
      conn.lastPong = Date.now();
      break;

    // Client -> Provider messages
    case 'tabs:list':
      forwardToProvider(conn, msg as TabsListRequest);
      break;

    case 'tab:attach':
      forwardToProvider(conn, msg as TabAttachRequest);
      break;

    case 'tab:detach':
      forwardToProvider(conn, msg as TabDetachRequest);
      break;

    case 'tab:create':
      forwardToProvider(conn, msg as TabCreateRequest);
      break;

    case 'ext:health':
    case 'ext:reload':
      forwardToProvider(conn, msg);
      break;

    case 'cdp:command':
      handleCdpCommand(conn, msg as CdpCommand);
      break;

    case 'cdp:subscribe':
      handleCdpSubscribe(conn, msg as CdpSubscribe);
      break;

    // Provider -> Client messages
    case 'tabs:list:response':
    case 'tab:attach:response':
    case 'tab:detach:response':
    case 'tab:create:response':
    case 'ext:health:response':
    case 'ext:reload:response':
      routeResponseToClient(msg);
      break;

    case 'cdp:response':
      handleCdpResponse(msg as CdpResponse);
      break;

    case 'cdp:event':
      handleCdpEvent(msg as CdpEvent);
      break;

    case 'tab:detached':
      broadcastToClients(msg as TabDetachedEvent);
      break;

    default:
      sendError(conn, ErrorCodes.INVALID_MESSAGE, `Unknown message type: ${msg.type}`, msg.id);
  }
}

function forwardToProvider(conn: Connection, msg: RelayMessage): void {
  if (!provider || !provider.authenticated) {
    sendError(conn, ErrorCodes.PROVIDER_OFFLINE, 'No provider connected', msg.id, msg.type);
    return;
  }
  logger.info('Forwarding to provider', { id: msg.id, type: msg.type });
  if (msg.id) {
    sendPending(provider, conn, msg, msg.id, `No response from provider for ${msg.type}`);
  } else {
    send(provider, msg);
  }
}

function sendPending(to: Connection, from: Connection, msg: RelayMessage, messageId: string, timeoutMessage: string): void {
  const relayId = randomUUID();
  const timer = setTimeout(() => {
    pendingCommands.delete(relayId);
    logger.warn('Provider command timeout', { id: messageId, type: msg.type });
    sendError(from, ErrorCodes.CDP_TIMEOUT, timeoutMessage, messageId, msg.type);
  }, CDP_TIMEOUT_MS);
  pendingCommands.set(relayId, { clientId: from.id, messageId, timer });
  send(to, { ...msg, id: relayId });
}

function takePending(relayId: string): PendingCommand | undefined {
  const pending = pendingCommands.get(relayId);
  if (pending) {
    clearTimeout(pending.timer);
    pendingCommands.delete(relayId);
  }
  return pending;
}

function handleCdpCommand(conn: Connection, msg: CdpCommand): void {
  if (!provider || !provider.authenticated) {
    sendError(conn, ErrorCodes.PROVIDER_OFFLINE, 'No provider connected', msg.id, msg.type);
    return;
  }

  if (!msg.id) {
    sendError(conn, ErrorCodes.INVALID_MESSAGE, 'cdp:command requires an id', undefined, msg.type);
    return;
  }

  sendPending(provider, conn, msg, msg.id, `No response for command ${msg.method}`);
}

function handleCdpSubscribe(conn: Connection, msg: CdpSubscribe): void {
  const { tabId, domain } = msg;
  if (!conn.subscriptions.has(tabId)) {
    conn.subscriptions.set(tabId, new Set());
  }
  conn.subscriptions.get(tabId)!.add(domain);

  // Forward domain enable to provider, without an id because the client gets its answer below
  if (provider && provider.authenticated) {
    send(provider, {
      type: 'cdp:command',
      tabId,
      method: `${domain}.enable`,
      params: {},
    });
  }

  send(conn, { type: 'cdp:subscribe:response', id: msg.id, success: true });
}

function handleCdpResponse(msg: CdpResponse): void {
  if (!msg.id) return;
  const pending = takePending(msg.id);
  if (!pending) return;
  const client = clients.get(pending.clientId);
  if (client) send(client, { ...msg, id: pending.messageId });
}

function handleCdpEvent(msg: CdpEvent): void {
  const domain = msg.method.split('.')[0];
  for (const [, client] of clients) {
    const domains = client.subscriptions.get(msg.tabId);
    if (domains?.has(domain)) {
      send(client, msg);
    }
  }
}

function routeResponseToClient(msg: RelayMessage): void {
  if (!msg.id) {
    logger.warn('Response without id, cannot route', { type: msg.type });
    return;
  }
  const pending = takePending(msg.id);
  if (!pending) {
    logger.warn('No pending command for response', { id: msg.id, type: msg.type });
    return;
  }
  const { clientId, messageId } = pending;
  const client = clients.get(clientId);
  if (client) {
    logger.info('Routing response to client', { id: messageId, type: msg.type, clientId });
    send(client, { ...msg, id: messageId });
  } else {
    logger.warn('Client not found for response', { id: messageId, type: msg.type, clientId });
  }
}

function broadcastToClients(msg: RelayMessage): void {
  for (const [, client] of clients) {
    send(client, msg);
  }
}

function handleDisconnect(conn: Connection): void {
  if (conn.role === 'provider' && provider?.id === conn.id) {
    logger.info('Provider disconnected', { id: conn.id });
    provider = null;
    // Notify all clients
    for (const [, client] of clients) {
      sendError(client, ErrorCodes.PROVIDER_OFFLINE, 'Provider disconnected');
    }
    // Fail all pending commands
    for (const relayId of [...pendingCommands.keys()]) {
      const { clientId, messageId } = takePending(relayId)!;
      const client = clients.get(clientId);
      if (client) {
        sendError(client, ErrorCodes.PROVIDER_OFFLINE, 'Provider disconnected', messageId);
      }
    }
  } else if (conn.role === 'client') {
    logger.info('Client disconnected', { id: conn.id });
    clients.delete(conn.id);
    // Clean up pending commands from this client
    for (const [relayId, pending] of pendingCommands) {
      if (pending.clientId === conn.id) takePending(relayId);
    }
  }
}

// Heartbeat checker - call periodically
export function checkHeartbeats(): void {
  const now = Date.now();

  if (provider && now - provider.lastPong > HEARTBEAT_DEAD_MS) {
    logger.warn('Provider heartbeat timeout', { id: provider.id });
    provider.ws.close();
  }

  for (const [, client] of clients) {
    if (now - client.lastPong > HEARTBEAT_DEAD_MS) {
      logger.warn('Client heartbeat timeout', { id: client.id });
      client.ws.close();
    }
  }
}

// Ping all connections
export function pingAll(): void {
  const msg: RelayMessage = { type: 'ping', ts: Date.now() };
  if (provider?.authenticated) {
    send(provider, msg);
    provider.ws.ping();
  }
  for (const [, client] of clients) {
    if (client.authenticated) {
      send(client, msg);
      client.ws.ping();
    }
  }
}

export function getStats(): { providerConnected: boolean; clientCount: number; pendingCommands: number } {
  return {
    providerConnected: provider !== null && provider.authenticated,
    clientCount: clients.size,
    pendingCommands: pendingCommands.size,
  };
}
