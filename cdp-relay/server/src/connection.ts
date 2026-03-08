import type { WebSocket } from 'ws';
import { randomUUID } from 'crypto';
import type { Connection, ConnectionRole, RelayMessage } from './types.js';

export function createConnection(ws: WebSocket, role: ConnectionRole = 'unauthenticated'): Connection {
  return {
    id: randomUUID(),
    ws,
    role,
    authenticated: false,
    lastPong: Date.now(),
    subscriptions: new Map(),
  };
}

export function send(conn: Connection, msg: RelayMessage): void {
  if (conn.ws.readyState === conn.ws.OPEN) {
    conn.ws.send(JSON.stringify(msg));
  }
}

export function sendError(conn: Connection, code: string, message: string, id?: string, originalType?: string): void {
  send(conn, { type: 'error', code, message, id, originalType });
}
