import {
  authResponse, pong, tabsListResponse, tabAttachResponse,
  tabDetachResponse, tabDetachedEvent, tabCreateResponse, cdpResponse, cdpEvent,
} from './lib/protocol.js';
import * as reconnect from './lib/reconnect.js';
import * as keepalive from './lib/keepalive.js';

// --- State ---
const state = {
  ws: null,
  sessionId: null,
  attachedTabs: new Map(), // tabId -> { title, url }
  config: {
    relayUrl: 'ws://127.0.0.1:18892/ws',
    token: '',
    autoReconnect: true,
  },
};

// --- Initialization ---

async function initialize() {
  // Load config
  const stored = await chrome.storage.local.get(['relayUrl', 'token', 'autoReconnect']);
  if (stored.relayUrl) state.config.relayUrl = stored.relayUrl;
  if (stored.token) state.config.token = stored.token;
  if (stored.autoReconnect !== undefined) state.config.autoReconnect = stored.autoReconnect;

  // Delay debugger recovery — give Chrome time to fully initialize
  setTimeout(async () => {
    try {
      const targets = await chrome.debugger.getTargets();
      for (const target of targets) {
        if (target.attached && target.tabId) {
          state.attachedTabs.set(target.tabId, { title: target.title || '', url: target.url || '' });
          chrome.action.setBadgeText({ text: 'CDP', tabId: target.tabId });
          chrome.action.setBadgeBackgroundColor({ color: '#4CAF50', tabId: target.tabId });
        }
      }
    } catch (e) {
      console.warn('Could not recover debugger targets:', e);
    }
  }, 2000);

  // Set up reconnection
  reconnect.init(connect);

  // Delay auto-connect — don't hit the relay immediately on startup
  if (state.config.token) {
    setTimeout(() => connect(), 3000);
  }
}

// --- WebSocket connection ---

function connect() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  if (!state.config.token) {
    console.warn('No token configured, skipping connection');
    return;
  }

  const url = `${state.config.relayUrl}?role=provider`;
  console.log('Connecting to relay:', url);

  try {
    state.ws = new WebSocket(url);
  } catch (e) {
    console.error('WebSocket creation failed:', e);
    if (state.config.autoReconnect) reconnect.schedule();
    return;
  }

  state.ws.onopen = () => {
    console.log('WebSocket connected');
    reconnect.reset();
  };

  state.ws.onmessage = (event) => {
    handleMessage(event.data);
  };

  state.ws.onclose = () => {
    console.log('WebSocket closed');
    state.sessionId = null;
    keepalive.stop();
    if (state.config.autoReconnect) reconnect.schedule();
  };

  state.ws.onerror = (e) => {
    console.error('WebSocket error:', e);
  };
}

function disconnect() {
  reconnect.reset();
  keepalive.stop();
  if (state.ws) {
    state.config.autoReconnect = false; // prevent reconnect on intentional disconnect
    state.ws.close();
    state.ws = null;
  }
  state.sessionId = null;
}

// --- Message handling ---

function handleMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    console.error('Invalid JSON from relay:', raw);
    return;
  }

  // Log non-heartbeat messages for debugging
  if (msg.type !== 'ping' && msg.type !== 'pong') {
    console.log('[handleMessage]', msg.type, msg.id || '');
  }

  switch (msg.type) {
    case 'auth:challenge':
      // Respond with token
      wsSend(authResponse(state.config.token, 'provider'));
      break;

    case 'auth:result':
      if (msg.success) {
        state.sessionId = msg.sessionId;
        console.log('Authenticated as provider, session:', msg.sessionId);
        keepalive.start(state.ws);
      } else {
        console.error('Auth failed:', msg.error);
        state.ws.close();
      }
      break;

    case 'ping':
      wsSend(pong(msg.ts));
      break;

    case 'pong':
      // keepalive acknowledged
      break;

    case 'tabs:list':
      handleTabsList(msg);
      break;

    case 'tab:attach':
      handleTabAttach(msg);
      break;

    case 'tab:detach':
      handleTabDetach(msg);
      break;

    case 'tab:create':
      handleTabCreate(msg);
      break;

    case 'ext:health':
      // Diagnostic: immediately respond to verify extension is alive
      wsSend(JSON.stringify({
        type: 'ext:health:response', id: msg.id, alive: true,
        version: chrome.runtime.getManifest().version,
        uptime: performance.now(),
        attachedTabs: state.attachedTabs.size,
        wsOpen: state.ws?.readyState === WebSocket.OPEN,
      }));
      break;

    case 'ext:reload':
      // Force reload the extension (picks up new code from disk)
      wsSend(JSON.stringify({
        type: 'ext:reload:response', id: msg.id, reloading: true,
      }));
      setTimeout(() => chrome.runtime.reload(), 500);
      break;

    case 'cdp:command':
      handleCdpCommand(msg);
      break;

    case 'error':
      console.warn('Error from relay:', msg.code, msg.message);
      break;

    default:
      console.warn('Unknown message type:', msg.type);
  }
}

// --- Tab operations ---

async function handleTabsList(msg) {
  try {
    const tabs = await chrome.tabs.query({});
    const tabInfos = tabs.map((tab) => ({
      tabId: tab.id,
      title: tab.title || '',
      url: tab.url || '',
      attached: state.attachedTabs.has(tab.id),
      favIconUrl: tab.favIconUrl || undefined,
    }));
    wsSend(tabsListResponse(msg.id, tabInfos));
  } catch (e) {
    console.error('tabs:list error:', e);
    wsSend(tabsListResponse(msg.id, []));
  }
}

async function handleTabAttach(msg) {
  const { id, tabId } = msg;
  if (state.attachedTabs.has(tabId)) {
    // Already attached
    wsSend(tabAttachResponse(id, tabId, true));
    return;
  }

  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    const tab = await chrome.tabs.get(tabId);
    state.attachedTabs.set(tabId, { title: tab.title || '', url: tab.url || '' });
    chrome.action.setBadgeText({ text: 'CDP', tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#4CAF50', tabId });
    wsSend(tabAttachResponse(id, tabId, true));
  } catch (e) {
    wsSend(tabAttachResponse(id, tabId, false, e.message));
  }
}

async function handleTabCreate(msg) {
  const { id, url } = msg;
  console.log('[tab:create] Received request', { id, url });
  try {
    const createOpts = url ? { url } : {};
    const tab = await chrome.tabs.create(createOpts);
    console.log('[tab:create] Tab created', { id, tabId: tab.id, title: tab.title });

    // Respond immediately with the tabId - don't block on attach
    const response = tabCreateResponse(id, tab.id, tab.title || '', tab.url || url || '');
    console.log('[tab:create] Sending response', { id, wsOpen: state.ws?.readyState === WebSocket.OPEN });
    wsSend(response);

    // Auto-attach in background (non-blocking)
    if (!url || (!url.startsWith('chrome://') && !url.startsWith('chrome-extension://'))) {
      autoAttachTab(tab.id, url || '');
    }
  } catch (e) {
    console.error('[tab:create] Error', { id, error: e.message });
    wsSend(tabCreateResponse(id, null, '', '', false, e.message));
  }
}

// Retry attach with backoff - new tabs need time to initialize
async function autoAttachTab(tabId, url) {
  const delays = [300, 600, 1200, 2000];
  for (const delay of delays) {
    await new Promise(r => setTimeout(r, delay));
    try {
      if (state.attachedTabs.has(tabId)) return; // already attached by a command
      await chrome.debugger.attach({ tabId }, '1.3');
      const tab = await chrome.tabs.get(tabId);
      state.attachedTabs.set(tabId, { title: tab.title || '', url: tab.url || url });
      chrome.action.setBadgeText({ text: 'CDP', tabId });
      chrome.action.setBadgeBackgroundColor({ color: '#4CAF50', tabId });
      console.log('Auto-attached tab', tabId);
      return;
    } catch (e) {
      // Tab may not be ready yet, retry
    }
  }
  console.warn('Auto-attach gave up for tab', tabId);
}

async function handleTabDetach(msg) {
  const { id, tabId } = msg;
  if (!state.attachedTabs.has(tabId)) {
    wsSend(tabDetachResponse(id, tabId, true)); // already detached
    return;
  }

  try {
    await chrome.debugger.detach({ tabId });
    state.attachedTabs.delete(tabId);
    chrome.action.setBadgeText({ text: '', tabId });
    wsSend(tabDetachResponse(id, tabId, true));
  } catch (e) {
    wsSend(tabDetachResponse(id, tabId, false, e.message));
  }
}

// --- CDP command execution ---

async function handleCdpCommand(msg) {
  const { id, tabId, method, params } = msg;

  if (!state.attachedTabs.has(tabId)) {
    wsSend(cdpResponse(id, tabId, null, { code: -1, message: `Tab ${tabId} is not attached` }));
    return;
  }

  try {
    const result = await chrome.debugger.sendCommand({ tabId }, method, params || {});
    wsSend(cdpResponse(id, tabId, result));
  } catch (e) {
    wsSend(cdpResponse(id, tabId, null, { code: -1, message: e.message }));
  }
}

// --- CDP event forwarding ---

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (state.ws && state.ws.readyState === WebSocket.OPEN && source.tabId) {
    wsSend(cdpEvent(source.tabId, method, params));
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId) {
    state.attachedTabs.delete(source.tabId);
    chrome.action.setBadgeText({ text: '', tabId: source.tabId });
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      wsSend(tabDetachedEvent(source.tabId, reason));
    }
  }
});

// --- Popup communication ---

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.action) {
    case 'getState':
      sendResponse({
        connected: state.ws?.readyState === WebSocket.OPEN,
        authenticated: !!state.sessionId,
        relayUrl: state.config.relayUrl,
        attachedTabs: [...state.attachedTabs.entries()].map(([tabId, info]) => ({
          tabId, ...info,
        })),
      });
      return true;

    case 'connect':
      state.config.autoReconnect = true;
      connect();
      sendResponse({ ok: true });
      return true;

    case 'disconnect':
      disconnect();
      sendResponse({ ok: true });
      return true;

    case 'attachTab':
      handleTabAttach({ id: 'popup-' + Date.now(), tabId: msg.tabId })
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;

    case 'detachTab':
      handleTabDetach({ id: 'popup-' + Date.now(), tabId: msg.tabId })
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true;
  }
});

// Config changes from options page
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.relayUrl) state.config.relayUrl = changes.relayUrl.newValue;
  if (changes.token) state.config.token = changes.token.newValue;
  if (changes.autoReconnect !== undefined) state.config.autoReconnect = changes.autoReconnect.newValue;
});

// --- Helpers ---

function wsSend(data) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(data);
  } else {
    console.warn('[wsSend] Message dropped - WebSocket not open', {
      wsExists: !!state.ws,
      readyState: state.ws?.readyState,
      dataPreview: typeof data === 'string' ? data.slice(0, 100) : 'non-string',
    });
  }
}

// --- Start ---
initialize();
