// Exponential backoff reconnection manager

const INITIAL_DELAY = 1000;
const MAX_DELAY = 30000;
const ALARM_NAME = 'cdp-relay-reconnect';

let attempts = 0;
let connectFn = null;

export function init(fn) {
  connectFn = fn;

  // chrome.alarms fallback: fires if service worker was killed during backoff
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME && connectFn) {
      connectFn();
    }
  });
}

export function schedule() {
  const delay = Math.min(INITIAL_DELAY * Math.pow(2, attempts), MAX_DELAY);
  attempts++;

  // Set both a setTimeout (works while SW is alive) and an alarm (survives SW death)
  setTimeout(() => {
    if (connectFn) connectFn();
  }, delay);

  // Alarm as fallback (minimum 1 minute granularity in Chrome, but better than nothing)
  chrome.alarms.create(ALARM_NAME, { delayInMinutes: Math.max(delay / 60000, 0.1) });
}

export function reset() {
  attempts = 0;
  chrome.alarms.clear(ALARM_NAME);
}
