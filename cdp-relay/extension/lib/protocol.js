// Message builder helpers

export function authResponse(token, role = 'provider') {
  return JSON.stringify({ type: 'auth:response', token, role });
}

export function pong(ts) {
  return JSON.stringify({ type: 'pong', ts });
}

export function ping() {
  return JSON.stringify({ type: 'ping', ts: Date.now() });
}

export function tabsListResponse(id, tabs) {
  return JSON.stringify({ type: 'tabs:list:response', id, tabs });
}

export function tabAttachResponse(id, tabId, success, error) {
  const msg = { type: 'tab:attach:response', id, tabId, success };
  if (error) msg.error = error;
  return JSON.stringify(msg);
}

export function tabDetachResponse(id, tabId, success, error) {
  const msg = { type: 'tab:detach:response', id, tabId, success };
  if (error) msg.error = error;
  return JSON.stringify(msg);
}

export function tabDetachedEvent(tabId, reason) {
  return JSON.stringify({ type: 'tab:detached', tabId, reason });
}

export function tabCreateResponse(id, tabId, title, url, success = true, error = undefined) {
  const msg = { type: 'tab:create:response', id, success };
  if (success) {
    msg.tabId = tabId;
    msg.title = title || '';
    msg.url = url || '';
  }
  if (error) msg.error = error;
  return JSON.stringify(msg);
}

export function cdpResponse(id, tabId, result, error) {
  const msg = { type: 'cdp:response', id, tabId };
  if (error) msg.error = error;
  else msg.result = result;
  return JSON.stringify(msg);
}

export function cdpEvent(tabId, method, params) {
  return JSON.stringify({ type: 'cdp:event', tabId, method, params });
}
