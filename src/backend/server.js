'use strict';
// HTTP + WebSocket server. Serves the UI and exposes the engine, on two listeners:
//
// - Local: plain HTTP on loopback. Whoever uses it is at this computer, so it needs
//   no login and acts as Admin. The Electron window is a browser pointed at it.
//   It rejects any request whose Host/Origin is not itself. That matters: WebSockets
//   are not covered by the browser same-origin policy, so without the Origin check
//   any web page open on this computer could drive the device.
// - Remote: HTTPS for other devices on the network, only while it is switched on in
//   Settings. Needs a login. Which listener a request came in on, never its address,
//   decides whether it is local.

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { LOCAL } = require('./access');
const { version } = require('../../package.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const COOKIE = 'opendgle';
const PUBLIC_FILES = ['/login.html', '/login.js', '/style.css']; // what the login page needs
const MAX_BACKLOG = 1024 * 1024; // drop a client that is this many bytes behind
const SNIFF_TIMEOUT_MS = 10000;
const TLS_HANDSHAKE = 0x16;

// Private address ranges. Remote access is for the local network, so it stays that
// way even if a router forwards the port from the internet.
const LAN = new net.BlockList();
LAN.addSubnet('10.0.0.0', 8);
LAN.addSubnet('172.16.0.0', 12);
LAN.addSubnet('192.168.0.0', 16);
LAN.addSubnet('169.254.0.0', 16);
LAN.addSubnet('100.64.0.0', 10);
LAN.addSubnet('127.0.0.0', 8);
const isLan = (address) => net.isIPv4(address ?? '') && LAN.check(address);

const originHost = (req) => {
  try { return new URL(req.headers.origin).host; } catch { return null; } // missing or bad origin
};
const tokenOf = (req) => new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})(?:;|$)`).exec(req.headers.cookie ?? '')?.[1] ?? null;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      text += chunk;
      if (text.length > 4096) { reject(new Error('Too long')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(JSON.parse(text) ?? {}); } catch (err) { reject(err); } });
    req.on('error', reject);
  });
}

/** Listen on `port`, walking upwards if it is taken. Resolves with the port used. */
function listenFrom(server, port, host) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryPort = (p) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        if (err.code === 'EADDRINUSE' && attempt++ < 20) tryPort(p + 1);
        else reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(p, host);
    };
    tryPort(port);
  });
}

function createServer({
  engine, access, uiDir, host = '127.0.0.1', port = 47121, remoteHost = '0.0.0.0', remotePort = 47150,
}) {
  let allowedHosts = new Set();

  function serveFile(req, res, rel) {
    // The UI is one flat folder, so nothing else needs to be reachable.
    if (!/^\/[\w-]+\.\w+$/.test(rel)) {
      res.writeHead(404).end('Not found');
      return;
    }
    const file = path.join(uiDir, rel);
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  /** The requested path, or null after answering a request that is not a plain read. */
  function readPath(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return null;
    }
    try {
      const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      return rel === '/' ? '/index.html' : rel;
    } catch {
      res.writeHead(400).end();
      return null;
    }
  }

  // --------------------------------------------------------------- local

  const local = http.createServer((req, res) => {
    if (!allowedHosts.has(req.headers.host)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    const rel = readPath(req, res);
    if (rel) serveFile(req, res, rel);
  });
  local.on('upgrade', (req, socket, head) => {
    const ok = allowedHosts.has(req.headers.host) && allowedHosts.has(originHost(req));
    upgrade(req, socket, head, ok ? () => LOCAL : null);
  });

  // -------------------------------------------------------------- remote

  async function onRemoteRequest(req, res) {
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(body));
    };
    const cookie = (value, extra = '') => ({ 'Set-Cookie': `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict${extra}` });

    if (req.method === 'POST') {
      if (originHost(req) !== req.headers.host) { json(403, { error: 'Forbidden' }); return; }
      if (req.url === '/login') {
        let body;
        try { body = await readJson(req); } catch { json(400, { error: 'Bad request' }); return; }
        try {
          json(200, {}, cookie(await access.login(body.username, body.password, req.socket.remoteAddress)));
        } catch (err) {
          json(err.status ?? 500, { error: err.status ? err.message : 'Could not log in' });
        }
        return;
      }
      if (req.url === '/logout') {
        access.logout(tokenOf(req));
        json(200, {}, cookie('', '; Max-Age=0'));
        return;
      }
    }

    const actor = access.actor(tokenOf(req));
    if (req.url === '/session') { json(actor ? 200 : 401, {}); return; }
    const rel = readPath(req, res);
    if (!rel) return;
    if (actor || PUBLIC_FILES.includes(rel)) serveFile(req, res, rel);
    else if (rel === '/index.html') serveFile(req, res, '/login.html');
    else res.writeHead(401).end('Log in first');
  }

  let remote = null; // { close } while listening

  async function openRemote() {
    const secure = https.createServer(access.certificate(), (req, res) => {
      onRemoteRequest(req, res).catch((err) => {
        console.error('[server]', err);
        res.destroy();
      });
    });
    secure.on('upgrade', (req, socket, head) => {
      const token = tokenOf(req);
      const ok = access.actor(token) && originHost(req) === req.headers.host;
      // Looked up again for every command, so changed rights apply at once.
      upgrade(req, socket, head, ok ? () => access.actor(token) : null);
    });
    // Someone typing the address without https:// gets sent to it.
    const redirect = http.createServer((req, res) => {
      if (!/^[\w.-]+(:\d+)?$/.test(req.headers.host ?? '')) { res.writeHead(400).end(); return; }
      res.writeHead(307, { Location: `https://${req.headers.host}/`, Connection: 'close' }).end();
    });

    // Both share one port: the first byte tells TLS from plain HTTP.
    const sockets = new Set();
    const front = net.createServer((socket) => {
      socket.on('error', () => { /* the other side went away */ });
      if (!isLan(socket.remoteAddress)) { socket.destroy(); return; }
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      const timeout = setTimeout(() => socket.destroy(), SNIFF_TIMEOUT_MS);
      socket.once('close', () => clearTimeout(timeout));
      socket.once('data', (first) => {
        clearTimeout(timeout);
        socket.pause();
        socket.unshift(first);
        (first[0] === TLS_HANDSHAKE ? secure : redirect).emit('connection', socket);
        process.nextTick(() => socket.resume());
      });
    });
    const usedPort = await listenFrom(front, remotePort, remoteHost);
    front.on('error', (err) => console.error('[server] remote access:', err.message));
    return {
      port: usedPort,
      close() {
        front.close();
        for (const socket of sockets) socket.destroy();
      },
    };
  }

  /** Open or close the remote listener to match the setting, one change at a time. */
  let syncing = Promise.resolve();
  let failed = false; // do not retry on every change, only when switched on again
  let closed = false;
  function syncRemote() {
    syncing = syncing.then(async () => {
      const want = access.enabled && !closed;
      if (!want) {
        failed = false;
        if (!remote) { if (access.remote.error) access.setRemote({}); return; }
        remote.close();
        remote = null;
        access.setRemote({});
      } else if (!remote && !failed) {
        try {
          remote = await openRemote();
          access.setRemote({ port: remote.port });
        } catch (err) {
          failed = true;
          console.error('[server] remote access:', err);
          access.setRemote({ error: `Could not start remote access: ${err.message}` });
        }
      }
    });
    return syncing;
  }

  // ----------------------------------------------------------- websocket

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

  /** getActor returns who is behind this connection right now; null refuses it. */
  function upgrade(req, socket, head, getActor) {
    socket.on('error', () => { /* the other side went away */ });
    if (!getActor || req.url !== '/ws') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.getActor = getActor;
      wss.emit('connection', ws);
    });
  }

  const broadcast = (text) => {
    for (const ws of wss.clients) {
      if (ws.readyState !== 1) continue;
      if (ws.bufferedAmount > MAX_BACKLOG) ws.terminate(); // e.g. a phone that left the network
      else ws.send(text);
    }
  };
  const sensationsMsg = () => JSON.stringify({ type: 'sensations', sensations: engine.sensations() });

  const timelinesMsg = () => JSON.stringify({ type: 'timelines', timelines: engine.timelines });

  const pawprintsMsg = () => JSON.stringify({ type: 'pawprints', pawprints: engine.paw.items, rules: engine.paw.rules });

  /** Tell a client the app version, who it is and, if that is an admin, the Network settings. */
  const sendAccess = (ws, actor) => {
    const { username, admin, local: isLocal } = actor;
    ws.send(JSON.stringify({ type: 'access', version, me: { username, admin, local: isLocal }, network: admin ? access.view() : null }));
  };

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

  access.on('changed', () => {
    for (const ws of wss.clients) {
      const actor = ws.getActor();
      if (!actor) ws.terminate(); // signed out or removed
      else if (ws.readyState === 1) sendAccess(ws, actor);
    }
    syncRemote();
  });

  wss.on('connection', (ws) => {
    ws.on('error', () => { /* bad frame or lost connection; ws closes it */ });
    sendAccess(ws, ws.getActor());
    ws.send(sensationsMsg());
    ws.send(timelinesMsg());
    ws.send(pawprintsMsg());
    ws.send(JSON.stringify({ type: 'state', state: engine.state() }));
    ws.on('message', async (raw) => {
      const actor = ws.getActor();
      if (!actor) { ws.terminate(); return; }
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (!msg || typeof msg.cmd !== 'string') return;
      const reply = (body) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'reply', id: msg.id ?? null, ...body })); };
      try {
        // Engine commands run right here, before anything is awaited, so they stay in order.
        const result = access.has(msg.cmd)
          ? await access.command(msg.cmd, msg.args, actor)
          : engine.command(msg.cmd, msg.args, actor);
        if (msg.id != null) reply({ result: result ?? null });
      } catch (err) {
        reply({ error: err.message });
      }
    });
  });

  /** Resolves with the local port. Remote access follows by itself if it is switched on. */
  async function listen() {
    const used = await listenFrom(local, port, host);
    allowedHosts = new Set([`127.0.0.1:${used}`, `localhost:${used}`]);
    await syncRemote();
    return used;
  }

  function close() {
    closed = true;
    for (const ws of wss.clients) ws.terminate();
    local.close();
    return syncRemote();
  }

  return { listen, close };
}

module.exports = { createServer };
