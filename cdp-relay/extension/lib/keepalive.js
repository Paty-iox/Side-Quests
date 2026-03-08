// WebSocket keepalive manager

import { ping } from './protocol.js';

const INTERVAL_MS = 20000;
let intervalId = null;

export function start(ws) {
  stop();
  intervalId = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(ping());
    }
  }, INTERVAL_MS);
}

export function stop() {
  if (intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
}
