import type { WebSocket } from 'ws';

// --- Protocol message types ---

export interface BaseMessage {
  type: string;
  id?: string;
}

// Auth
export interface AuthChallenge extends BaseMessage {
  type: 'auth:challenge';
  nonce: string;
}

export interface AuthResponse extends BaseMessage {
  type: 'auth:response';
  token: string;
  role: 'provider' | 'client';
}

export interface AuthResult extends BaseMessage {
  type: 'auth:result';
  success: boolean;
  sessionId?: string;
  error?: string;
}

// Tabs
export interface TabInfo {
  tabId: number;
  title: string;
  url: string;
  attached: boolean;
  favIconUrl?: string;
}

export interface TabsListRequest extends BaseMessage {
  type: 'tabs:list';
}

export interface TabsListResponse extends BaseMessage {
  type: 'tabs:list:response';
  tabs: TabInfo[];
}

export interface TabAttachRequest extends BaseMessage {
  type: 'tab:attach';
  tabId: number;
}

export interface TabAttachResponse extends BaseMessage {
  type: 'tab:attach:response';
  tabId: number;
  success: boolean;
  error?: string;
}

export interface TabDetachRequest extends BaseMessage {
  type: 'tab:detach';
  tabId: number;
}

export interface TabDetachResponse extends BaseMessage {
  type: 'tab:detach:response';
  tabId: number;
  success: boolean;
  error?: string;
}

export interface TabCreateRequest extends BaseMessage {
  type: 'tab:create';
  url?: string;
}

export interface TabCreateResponse extends BaseMessage {
  type: 'tab:create:response';
  tabId?: number;
  title?: string;
  url?: string;
  success: boolean;
  error?: string;
}

export interface TabDetachedEvent extends BaseMessage {
  type: 'tab:detached';
  tabId: number;
  reason: string;
}

// CDP
export interface CdpCommand extends BaseMessage {
  type: 'cdp:command';
  tabId: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface CdpResponse extends BaseMessage {
  type: 'cdp:response';
  tabId: number;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface CdpEvent extends BaseMessage {
  type: 'cdp:event';
  tabId: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface CdpSubscribe extends BaseMessage {
  type: 'cdp:subscribe';
  tabId: number;
  domain: string;
}

export interface CdpSubscribeResponse extends BaseMessage {
  type: 'cdp:subscribe:response';
  success: boolean;
}

// Heartbeat
export interface Ping extends BaseMessage {
  type: 'ping';
  ts: number;
}

export interface Pong extends BaseMessage {
  type: 'pong';
  ts: number;
}

// Extension diagnostics
export interface ExtHealthRequest extends BaseMessage {
  type: 'ext:health';
}

export interface ExtHealthResponse extends BaseMessage {
  type: 'ext:health:response';
  alive: boolean;
  version: string;
  uptime: number;
  attachedTabs: number;
  wsOpen: boolean;
}

export interface ExtReloadRequest extends BaseMessage {
  type: 'ext:reload';
}

export interface ExtReloadResponse extends BaseMessage {
  type: 'ext:reload:response';
  reloading: boolean;
}

// Error
export interface ErrorMessage extends BaseMessage {
  type: 'error';
  code: string;
  message: string;
  originalType?: string;
}

// Union type for all relay messages
export type RelayMessage =
  | AuthChallenge | AuthResponse | AuthResult
  | TabsListRequest | TabsListResponse
  | TabAttachRequest | TabAttachResponse
  | TabDetachRequest | TabDetachResponse
  | TabCreateRequest | TabCreateResponse
  | TabDetachedEvent
  | CdpCommand | CdpResponse | CdpEvent
  | CdpSubscribe | CdpSubscribeResponse
  | ExtHealthRequest | ExtHealthResponse
  | ExtReloadRequest | ExtReloadResponse
  | Ping | Pong | ErrorMessage;

// --- Internal server types ---

export type ConnectionRole = 'provider' | 'client' | 'unauthenticated';

export interface Connection {
  id: string;
  ws: WebSocket;
  role: ConnectionRole;
  authenticated: boolean;
  lastPong: number;
  subscriptions: Map<number, Set<string>>; // tabId -> CDP domains
}

export const ErrorCodes = {
  AUTH_FAILED: 'AUTH_FAILED',
  TAB_NOT_ATTACHED: 'TAB_NOT_ATTACHED',
  TAB_NOT_FOUND: 'TAB_NOT_FOUND',
  PROVIDER_OFFLINE: 'PROVIDER_OFFLINE',
  CDP_ERROR: 'CDP_ERROR',
  CDP_TIMEOUT: 'CDP_TIMEOUT',
  INVALID_MESSAGE: 'INVALID_MESSAGE',
  RATE_LIMITED: 'RATE_LIMITED',
} as const;
