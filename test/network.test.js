'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');
const { Access } = require('../src/backend/access');
const { createCertificate, isUsable } = require('../src/backend/certificate');
const { Engine } = require('../src/backend/engine');
const { SimTransport } = require('../src/backend/sim-transport');
const { Store } = require('../src/backend/store');
const { createServer } = require('../src/backend/server');

const PASSWORD = 'correct horse';

/** A whole backend with both listeners on loopback. */
async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendgle-test-'));
  const store = new Store(dir);
  const engine = new Engine({ transport: new SimTransport(), store });
  const access = new Access({ store });
  const server = createServer({
    engine, access, uiDir: path.join(__dirname, '..', 'src', 'ui'), port: 0, remoteHost: '127.0.0.1', remotePort: 0,
  });
  const port = await server.listen();
  const clients = [];
  t.after(async () => {
    clients.forEach((c) => c.ws.terminate());
    await server.close();
    store.flush();
  });

  async function open(url, headers) {
    const ws = new WebSocket(url, { headers, rejectUnauthorized: false });
    const client = { ws, access: null, closed: new Promise((r) => ws.on('close', r)) };
    const waiting = new Map();
    let id = 0;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'access') client.access = msg;
      if (msg.type === 'reply') waiting.get(msg.id)(msg);
    });
    client.send = (cmd, args) => new Promise((resolve, reject) => {
      waiting.set(++id, (m) => (m.error ? reject(new Error(m.error)) : resolve(m.result)));
      ws.send(JSON.stringify({ id, cmd, args }));
    });
    clients.push(client);
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    await client.send('setSettings', {}); // by now the first messages are in
    return client;
  }

  const remoteHost = () => `127.0.0.1:${access.remote.port}`;
  const request = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = (url.startsWith('https') ? https : http).request(url, { method, headers, rejectUnauthorized: false, agent: false }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const login = (username, password = PASSWORD, origin = `https://${remoteHost()}`) => request(`https://${remoteHost()}/login`, {
    method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ username, password }),
  });
  return {
    engine, access, store, dir, request, login, remoteHost,
    local: () => open(`ws://127.0.0.1:${port}/ws`, { Origin: `http://127.0.0.1:${port}` }),
    remote: async (username) => {
      const res = await login(username);
      assert.strictEqual(res.status, 200);
      return open(`wss://${remoteHost()}/ws`, { Origin: `https://${remoteHost()}`, Cookie: res.headers['set-cookie'][0].split(';')[0] });
    },
    openRemote: (headers) => open(`wss://${remoteHost()}/ws`, headers),
  };
}

/** Switch remote access on and add an ordinary user and an admin. */
async function withUsers(t) {
  const r = await rig(t);
  const local = await r.local();
  await local.send('addUser', { username: 'guest', password: PASSWORD });
  await local.send('addUser', { username: 'boss', password: PASSWORD, admin: true });
  await local.send('setRemoteAccess', { enabled: true });
  while (!r.access.remote.port) await new Promise((res) => setTimeout(res, 5));
  const id = (name) => r.access.users.find((u) => u.username === name).id;
  return { ...r, at: local, id };
}

test('the certificate is well formed, self-signed and expires in time', () => {
  const pair = createCertificate(['my-pc', '192.168.1.20']);
  const cert = new crypto.X509Certificate(pair.cert);
  assert.ok(cert.verify(cert.publicKey));
  assert.ok(cert.checkHost('my-pc'));
  assert.ok(cert.checkIP('192.168.1.20'));
  assert.strictEqual(cert.ca, false);
  assert.ok(Date.parse(cert.validTo) - Date.parse(cert.validFrom) <= 825 * 86400000);
  assert.ok(isUsable(pair));
  assert.ok(!isUsable(pair, Date.now() + 790 * 86400000));
  assert.ok(!isUsable(null));
});

test('this computer is Admin and nobody else can be', async (t) => {
  const { at, access } = await withUsers(t);
  assert.deepStrictEqual(at.access.me, { username: 'Admin', admin: true, local: true });
  for (const username of ['Admin', 'admin', ' ADMIN ', 'Аdmin' /* Cyrillic A */, '', 'a b']) {
    await assert.rejects(at.send('addUser', { username, password: PASSWORD }), undefined, username);
  }
  await assert.rejects(at.send('addUser', { username: 'GUEST', password: PASSWORD }), /already/);
  await assert.rejects(at.send('addUser', { username: 'other', password: 'short' }), /at least/);
  assert.strictEqual(access.users.length, 2);
});

test('remote access is off until switched on, and off again ends every session', async (t) => {
  const r = await rig(t);
  assert.strictEqual(r.access.remote.port, null);
  const local = await r.local();
  await local.send('addUser', { username: 'guest', password: PASSWORD });
  await local.send('setRemoteAccess', { enabled: true });
  while (!r.access.remote.port) await new Promise((res) => setTimeout(res, 5));
  const guest = await r.remote('guest');
  await local.send('setRemoteAccess', { enabled: false });
  await guest.closed;
  while (r.access.remote.port) await new Promise((res) => setTimeout(res, 5));
  assert.strictEqual(r.access._sessions.size, 0);
});

test('without a login only the login page is served', async (t) => {
  const r = await withUsers(t);
  const base = `https://${r.remoteHost()}`;
  const home = await r.request(`${base}/`);
  assert.match(home.text, /id="login"/);
  assert.strictEqual((await r.request(`${base}/app.js`)).status, 401);
  assert.strictEqual((await r.request(`${base}/session`)).status, 401);
  await assert.rejects(r.openRemote({ Origin: base }), /403/);
  // Plain HTTP is sent to HTTPS on the same port.
  const plain = await r.request(`http://${r.remoteHost()}/`);
  assert.strictEqual(plain.status, 307);
  assert.strictEqual(plain.headers.location, `${base}/`);
});

test('login: wrong details, other sites and too many attempts are refused', async (t) => {
  const r = await withUsers(t);
  assert.strictEqual((await r.login('guest', 'wrong password')).status, 401);
  assert.strictEqual((await r.login('nobody')).status, 401);
  assert.strictEqual((await r.login('Admin', '')).status, 401);
  assert.strictEqual((await r.login('guest', PASSWORD, 'https://evil.example')).status, 403);
  const ok = await r.login('Guest');
  assert.strictEqual(ok.status, 200);
  assert.match(ok.headers['set-cookie'][0], /HttpOnly; Secure; SameSite=Strict/);
  const cookie = ok.headers['set-cookie'][0].split(';')[0];
  await assert.rejects(r.openRemote({ Origin: 'https://evil.example', Cookie: cookie }), /403/);
  const signedIn = (p) => r.request(`https://${r.remoteHost()}${p}`, { headers: { Cookie: cookie } });
  assert.strictEqual((await signedIn('/app.js')).status, 200);
  for (const p of ['/%00', '/..%5c..%5cpackage.json', '/..%2f..%2fpackage.json']) assert.strictEqual((await signedIn(p)).status, 404, p);
  const many = await Promise.all(Array.from({ length: 12 }, () => r.login('guest', 'wrong password')));
  assert.ok(many.some((x) => x.status === 429));
  assert.strictEqual((await r.login('guest')).status, 429);
});

test('a user who is not an admin can lower a limit but not raise it or manage users', async (t) => {
  const { remote, engine, id } = await withUsers(t);
  const guest = await remote('guest');
  assert.deepStrictEqual(guest.access, { type: 'access', version: require('../package.json').version, me: { username: 'guest', admin: false, local: false }, network: null });
  await guest.send('setLimit', { channel: 'A', value: 30 });
  await assert.rejects(guest.send('setLimit', { channel: 'A', value: 31 }), /Only an admin/);
  await assert.rejects(guest.send('setLimit', { channel: 'A', value: '200' }), /Only an admin/);
  assert.strictEqual(engine.ch.A.limit, 30);
  await guest.send('setLevel', { channel: 'A', value: 20 });
  assert.strictEqual(engine.ch.A.level, 20);
  for (const [cmd, args] of [
    ['getNetwork'], ['setRemoteAccess', { enabled: false }], ['addUser', { username: 'x', password: PASSWORD, admin: true }],
    ['updateUser', { id: id('guest'), admin: true }], ['removeUser', { id: id('boss') }],
  ]) await assert.rejects(guest.send(cmd, args), /Only an admin/, cmd);
});

test('a remote admin can raise limits and manage users, but not touch Admin or remote access', async (t) => {
  const { remote, engine, access, id } = await withUsers(t);
  const boss = await remote('boss');
  await boss.send('setLimit', { channel: 'B', value: 90 });
  assert.strictEqual(engine.ch.B.limit, 90);
  await boss.send('addUser', { username: 'third', password: PASSWORD });
  await boss.send('removeUser', { id: id('third') });
  const local = boss.access.network.users.find((u) => u.local);
  assert.strictEqual(local.username, 'Admin');
  await assert.rejects(boss.send('updateUser', { id: local.id, admin: false }), /cannot be changed/);
  await assert.rejects(boss.send('updateUser', { id: local.id, password: PASSWORD }), /cannot be changed/);
  await assert.rejects(boss.send('removeUser', { id: local.id }), /cannot be changed/);
  await assert.rejects(boss.send('addUser', { username: 'admin', password: PASSWORD }), /belongs to this computer/);
  await assert.rejects(boss.send('setRemoteAccess', { enabled: false }), /at the computer/);
  assert.ok(access.enabled);
  assert.ok(!JSON.stringify(boss.access).includes(access.users[0].hash));
});

test('changes to a user apply to open connections at once', async (t) => {
  const { at, remote, login, id } = await withUsers(t);
  const guest = await remote('guest');
  await at.send('updateUser', { id: id('guest'), admin: true });
  await guest.send('setLimit', { channel: 'A', value: 60 });
  await at.send('updateUser', { id: id('guest'), admin: false });
  await assert.rejects(guest.send('setLimit', { channel: 'A', value: 70 }), /Only an admin/);
  await at.send('updateUser', { id: id('guest'), password: 'a new password' });
  await guest.closed;
  assert.strictEqual((await login('guest')).status, 401);
  assert.strictEqual((await login('guest', 'a new password')).status, 200);
  const boss = await remote('boss');
  await at.send('removeUser', { id: id('boss') });
  await boss.closed;
  assert.strictEqual((await login('boss')).status, 401);
});

test('users survive a restart, without their passwords being stored', async (t) => {
  const { store, dir } = await withUsers(t);
  store.flush();
  const again = new Access({ store: new Store(dir) });
  assert.ok(again.enabled);
  assert.deepStrictEqual(again.users.map((u) => [u.username, u.admin]), [['guest', false], ['boss', true]]);
  assert.ok(await again.login('guest', PASSWORD, 'x'));
  assert.ok(!fs.readFileSync(path.join(dir, 'users.json'), 'utf8').includes(PASSWORD));
});
