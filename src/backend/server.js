'use strict';
// Local HTTP + WebSocket server. Serves the UI and exposes the engine.
// The Electron window is just a browser pointed at this server, so the same
// UI can later be opened from another machine once LAN access is added.
//
// For now it binds to loopback only and rejects any request whose Host/Origin
// is not this server. That matters: WebSockets are not covered by the browser
// same-origin policy, so without the Origin check any web page open on this
// computer could drive the device.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function createServer({ engine, uiDir, host = '127.0.0.1', port = 47121 }) {
  let allowedHosts = new Set();

  const server = http.createServer((req, res) => {
    if (!allowedHosts.has(req.headers.host)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (rel === '/') rel = '/index.html';
    const file = path.join(uiDir, rel);
    if (!file.startsWith(uiDir + path.sep)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws://" + req.headers.host,
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let originHost = null;
    try { originHost = new URL(req.headers.origin).host; } catch { /* missing or bad origin */ }
    const ok = req.url === '/ws' && allowedHosts.has(req.headers.host) && allowedHosts.has(originHost);
    if (!ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  const broadcast = (text) => {
    for (const ws of wss.clients) if (ws.readyState === 1) ws.send(text);
  };
  const sensationsMsg = () => JSON.stringify({ type: 'sensations', sensations: engine.sensations() });

  const timelinesMsg = () => JSON.stringify({ type: 'timelines', timelines: engine.timelines });

  const pawprintsMsg = () => JSON.stringify({ type: 'pawprints', pawprints: engine.paw.items });

  engine.on('state', (json) => broadcast(`{"type":"state","state":${json}}`));
  engine.on('sensations', () => broadcast(sensationsMsg()));
  engine.on('timelines', () => broadcast(timelinesMsg()));
  engine.on('pawprints', () => broadcast(pawprintsMsg()));
  // About 40 small messages a second. A client that falls behind skips some rather than lagging.
  engine.on('audio', (json) => {
    const text = `{"type":"audio","audio":${json}}`;
    for (const ws of wss.clients) if (ws.readyState === 1 && ws.bufferedAmount < 16384) ws.send(text);
  });
  engine.on('notice', (message) => broadcast(JSON.stringify({ type: 'notice', message })));

  wss.on('connection', (ws) => {
    ws.send(sensationsMsg());
    ws.send(timelinesMsg());
    ws.send(pawprintsMsg());
    ws.send(JSON.stringify({ type: 'state', state: engine.state() }));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg.cmd !== 'string') return;
      try {
        const result = engine.command(msg.cmd, msg.args);
        if (msg.id != null) ws.send(JSON.stringify({ type: 'reply', id: msg.id, result: result ?? null }));
      } catch (err) {
        ws.send(JSON.stringify({ type: 'reply', id: msg.id ?? null, error: err.message }));
      }
    });
  });

  /** Listen on `port`, walking upwards if it is taken. Resolves with the port used. */
  function listen() {
    return new Promise((resolve, reject) => {
      let attempt = 0;
      const tryPort = (p) => {
        server.once('error', (err) => {
          if (err.code === 'EADDRINUSE' && attempt++ < 20) tryPort(p + 1);
          else reject(err);
        });
        server.listen(p, host, () => {
          server.removeAllListeners('error');
          allowedHosts = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
          resolve(p);
        });
      };
      tryPort(port);
    });
  }

  function close() {
    for (const ws of wss.clients) ws.terminate();
    server.close();
  }

  return { listen, close };
}

module.exports = { createServer };
