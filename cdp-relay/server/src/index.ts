import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { URL } from 'url';
import { handleNewConnection, checkHeartbeats, pingAll, getStats } from './relay.js';
import { loadOrCreateToken } from './auth.js';
import { logger } from './logger.js';

const PORT = parseInt(process.env.CDP_RELAY_PORT || '18892', 10);

const token = loadOrCreateToken();

// HTTP server for health check
const httpServer = createServer((req, res) => {
  if (req.url === '/health') {
    const stats = getStats();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(stats));
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

// WebSocket server
const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  const role = url.searchParams.get('role');
  handleNewConnection(ws, role);
});

// Heartbeat: ping every 20s, check for dead connections every 30s
setInterval(pingAll, 20_000);
setInterval(checkHeartbeats, 30_000);

httpServer.listen(PORT, '127.0.0.1', () => {
  logger.info(`CDP Relay server listening on ws://127.0.0.1:${PORT}/ws`);
  logger.info(`Health check at http://127.0.0.1:${PORT}/health`);
  console.log('');
  console.log(`  Token: ${token}`);
  console.log('');
  console.log('  Enter this token in the Chrome extension options page.');
  console.log('');
});
