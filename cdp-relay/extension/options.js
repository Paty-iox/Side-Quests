const relayUrlInput = document.getElementById('relayUrl');
const tokenInput = document.getElementById('token');
const autoReconnectInput = document.getElementById('autoReconnect');
const saveBtn = document.getElementById('saveBtn');
const savedMsg = document.getElementById('savedMsg');

// Load saved settings
chrome.storage.local.get(['relayUrl', 'token', 'autoReconnect'], (data) => {
  relayUrlInput.value = data.relayUrl || 'ws://127.0.0.1:18892/ws';
  tokenInput.value = data.token || '';
  autoReconnectInput.checked = data.autoReconnect !== false;
});

// Save
saveBtn.addEventListener('click', () => {
  chrome.storage.local.set({
    relayUrl: relayUrlInput.value.trim(),
    token: tokenInput.value.trim(),
    autoReconnect: autoReconnectInput.checked,
  }, () => {
    savedMsg.classList.add('show');
    setTimeout(() => savedMsg.classList.remove('show'), 2000);
  });
});
