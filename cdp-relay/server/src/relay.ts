import type { WebSocket } from 'ws';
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

// messageId -> clientConnectionId (for routing CDP responses back)
const pendingCommands = new Map<string, string>();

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
  // Tag the message ID so we can route the response back
  if (msg.id) {
    pendingCommands.set(msg.id, conn.id);

    // Timeout for non-CDP commands forwarded to provider (same as CDP timeout)
    setTimeout(() => {
      if (pendingCommands.has(msg.id!)) {
        logger.warn('Provider command timeout', { id: msg.id, type: msg.type });
        pendingCommands.delete(msg.id!);
        const client = clients.get(conn.id);
        if (client) {
          sendError(client, ErrorCodes.CDP_TIMEOUT, `No response from provider for ${msg.type}`, msg.id, msg.type);
        }
      }
    }, CDP_TIMEOUT_MS);
  }
  logger.info('Forwarding to provider', { id: msg.id, type: msg.type });
  send(provider, msg);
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

  pendingCommands.set(msg.id, conn.id);
  send(provider, msg);

  // Timeout for unresponsive provider
  setTimeout(() => {
    if (pendingCommands.has(msg.id!)) {
      pendingCommands.delete(msg.id!);
      const client = clients.get(conn.id);
      if (client) {
        sendError(client, ErrorCodes.CDP_TIMEOUT, `No response for command ${msg.method}`, msg.id, msg.type);
      }
    }
  }, CDP_TIMEOUT_MS);
}

function handleCdpSubscribe(conn: Connection, msg: CdpSubscribe): void {
  const { tabId, domain } = msg;
  if (!conn.subscriptions.has(tabId)) {
    conn.subscriptions.set(tabId, new Set());
  }
  conn.subscriptions.get(tabId)!.add(domain);

  // Forward domain enable to provider
  if (provider && provider.authenticated) {
    send(provider, {
      type: 'cdp:command',
      id: msg.id,
      tabId,
      method: `${domain}.enable`,
      params: {},
    });
  }

  send(conn, { type: 'cdp:subscribe:response', id: msg.id, success: true });
}

function handleCdpResponse(msg: CdpResponse): void {
  if (!msg.id) return;
  const clientId = pendingCommands.get(msg.id);
  if (!clientId) return;
  pendingCommands.delete(msg.id);
  const client = clients.get(clientId);
  if (client) send(client, msg);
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
  const clientId = pendingCommands.get(msg.id);
  if (!clientId) {
    logger.warn('No pending command for response', { id: msg.id, type: msg.type });
    return;
  }
  pendingCommands.delete(msg.id);
  const client = clients.get(clientId);
  if (client) {
    logger.info('Routing response to client', { id: msg.id, type: msg.type, clientId });
    send(client, msg);
  } else {
    logger.warn('Client not found for response', { id: msg.id, type: msg.type, clientId });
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
    for (const [msgId, clientId] of pendingCommands) {
      const client = clients.get(clientId);
      if (client) {
        sendError(client, ErrorCodes.PROVIDER_OFFLINE, 'Provider disconnected', msgId);
      }
    }
    pendingCommands.clear();
  } else if (conn.role === 'client') {
    logger.info('Client disconnected', { id: conn.id });
    clients.delete(conn.id);
    // Clean up pending commands from this client
    for (const [msgId, clientId] of pendingCommands) {
      if (clientId === conn.id) pendingCommands.delete(msgId);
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
