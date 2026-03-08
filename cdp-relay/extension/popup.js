const statusDot = document.getElementById('statusDot');
const relayUrlEl = document.getElementById('relayUrl');
const actionsEl = document.getElementById('actions');
const tabListEl = document.getElementById('tabList');

let currentState = null;

function render(state) {
  currentState = state;

  // Connection status
  statusDot.className = 'status-dot ' + (state.connected ? 'connected' : 'disconnected');
  relayUrlEl.textContent = state.relayUrl || 'Not configured';

  // Connect/disconnect button
  actionsEl.innerHTML = '';
  if (state.connected) {
    const btn = document.createElement('button');
    btn.className = 'btn danger';
    btn.textContent = 'Disconnect';
    btn.onclick = () => chrome.runtime.sendMessage({ action: 'disconnect' }, refresh);
    actionsEl.appendChild(btn);
  } else {
    const btn = document.createElement('button');
    btn.className = 'btn primary';
    btn.textContent = 'Connect';
    btn.onclick = () => chrome.runtime.sendMessage({ action: 'connect' }, () => setTimeout(refresh, 500));
    actionsEl.appendChild(btn);
  }

  // Tab list
  renderTabs();
}

async function renderTabs() {
  const tabs = await chrome.tabs.query({});
  const attachedSet = new Set((currentState.attachedTabs || []).map(t => t.tabId));

  if (tabs.length === 0) {
    tabListEl.innerHTML = '<div class="empty">No tabs open</div>';
    return;
  }

  tabListEl.innerHTML = '';
  for (const tab of tabs) {
    const item = document.createElement('div');
    item.className = 'tab-item';

    // Favicon
    const favicon = document.createElement('img');
    favicon.className = 'tab-favicon';
    favicon.src = tab.favIconUrl || 'icons/icon-16.png';
    favicon.onerror = () => { favicon.src = 'icons/icon-16.png'; };
    item.appendChild(favicon);

    // Info
    const info = document.createElement('div');
    info.className = 'tab-info';
    const title = document.createElement('div');
    title.className = 'tab-title';
    title.textContent = tab.title || 'Untitled';
    info.appendChild(title);
    const url = document.createElement('div');
    url.className = 'tab-url';
    url.textContent = tab.url || '';
    info.appendChild(url);
    item.appendChild(info);

    // Attach/detach button
    const isAttached = attachedSet.has(tab.id);
    const btn = document.createElement('button');
    btn.className = 'btn small ' + (isAttached ? 'danger' : 'primary');
    btn.textContent = isAttached ? 'Detach' : 'Attach';
    btn.onclick = () => {
      const action = isAttached ? 'detachTab' : 'attachTab';
      chrome.runtime.sendMessage({ action, tabId: tab.id }, refresh);
    };
    item.appendChild(btn);

    tabListEl.appendChild(item);
  }
}

function refresh() {
  chrome.runtime.sendMessage({ action: 'getState' }, (state) => {
    if (state) render(state);
  });
}

// Initial load
refresh();
