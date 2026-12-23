'use strict';
// Who may use OpenDGLE, and what they may do. Someone at this computer is always
// "Admin": that account has no password, is not stored, and cannot be changed or
// signed in to. Everyone else is a user from the list and signs in over the network.

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const os = require('node:os');
const { promisify } = require('node:util');
const { createCertificate, isUsable, fingerprint } = require('./certificate');

const scrypt = promisify(crypto.scrypt);

const LOCAL_ID = 'local';
const LOCAL = Object.freeze({ id: LOCAL_ID, username: 'Admin', admin: true, local: true });
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const MAX_USERS = 50;
const SESSION_MS = 7 * 24 * 3600 * 1000;
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_ATTEMPTS = 10; // per address and window, successful or not

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

function cleanUsername(value) {
  const name = String(value ?? '').trim();
  // Plain ASCII, so nobody can pick a name that only looks like someone else's.
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(name)) {
    throw new Error('A username is 1 to 32 letters, digits, dots, dashes or underscores');
  }
  if (sameName(name, LOCAL.username)) throw new Error('The username Admin belongs to this computer');
  return name;
}

function checkPassword(value) {
  if (typeof value !== 'string' || value.length < MIN_PASSWORD) {
    throw new Error(`A password needs at least ${MIN_PASSWORD} characters`);
  }
  if (value.length > MAX_PASSWORD) throw new Error('That password is too long');
  return value;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return { salt: salt.toString('hex'), hash: (await scrypt(password, salt, 32)).toString('hex') };
}

/** IPv4 addresses other devices might reach this computer at. */
function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    .map((a) => a.address);
}

class Access extends EventEmitter {
  /** Emits 'changed' when users, their rights or remote access change. */
  constructor({ store }) {
    super();
    this.store = store;
    this.enabled = store.load('network', {})?.enabled === true;
    const saved = store.load('users', []);
    this.users = (Array.isArray(saved) ? saved : []).filter((u) => u && u.id && u.id !== LOCAL_ID
      && typeof u.username === 'string' && !sameName(u.username, LOCAL.username) && u.salt && u.hash);
    this.remote = { port: null, error: null }; // kept up to date by the server
    this._sessions = new Map(); // token -> { userId, expires }. Not stored: a restart signs everyone out.
    this._attempts = new Map(); // address -> { count, until }
    this._certificate = null;
  }

  certificate() {
    if (!isUsable(this._certificate)) {
      this._certificate = this.store.load('certificate', null);
      if (!isUsable(this._certificate)) {
        const host = os.hostname();
        this._certificate = createCertificate([/^[A-Za-z0-9.-]+$/.test(host) ? host : 'opendgle', ...lanAddresses()]);
        this.store.save('certificate', this._certificate);
      }
    }
    return this._certificate;
  }

  setRemote(remote) {
    this.remote = { port: null, error: null, ...remote };
    this.emit('changed');
  }

  // ------------------------------------------------------------ sessions

  /** Returns a session token, or throws an error with an HTTP status. */
  async login(username, password, address) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const now = Date.now();
    for (const [key, a] of this._attempts) if (a.until <= now) this._attempts.delete(key);
    for (const [key, s] of this._sessions) if (s.expires <= now) this._sessions.delete(key);

    // Counted before the slow part, so many attempts at once do not slip through.
    const attempts = this._attempts.get(address) ?? { count: 0, until: now + LOGIN_WINDOW_MS };
    this._attempts.set(address, attempts);
    if (++attempts.count > LOGIN_ATTEMPTS) throw fail(429, 'Too many attempts. Wait a minute and try again.');

    const find = () => this.users.find((u) => sameName(u.username, String(username ?? '').trim()));
    const user = find();
    const text = typeof password === 'string' ? password.slice(0, MAX_PASSWORD + 1) : '';
    // An unknown username takes as long as a wrong password, so the two look the same.
    const hash = await scrypt(text, Buffer.from(user?.salt ?? '00', 'hex'), 32);
    const ok = user && crypto.timingSafeEqual(hash, Buffer.from(user.hash, 'hex'));
    // The user may have been removed or given a new password in the meantime.
    if (!ok || find()?.hash !== user.hash) throw fail(401, 'Wrong username or password');
    const token = crypto.randomBytes(32).toString('hex');
    this._sessions.set(token, { userId: user.id, expires: now + SESSION_MS });
    return token;
  }

  logout(token) {
    if (this._sessions.delete(token)) this.emit('changed');
  }

  /** The signed-in user as of right now, or null. */
  actor(token) {
    const session = this._sessions.get(token);
    if (!session || session.expires <= Date.now()) return null;
    const user = this.users.find((u) => u.id === session.userId);
    return user ? { id: user.id, username: user.username, admin: user.admin === true, local: false } : null;
  }

  _signOut(userId = null) {
    for (const [token, s] of this._sessions) if (userId === null || s.userId === userId) this._sessions.delete(token);
  }

  // ------------------------------------------------------------ commands

  has(name) {
    return Object.hasOwn(COMMANDS, name);
  }

  async command(name, args, actor) {
    if (!actor.admin) throw new Error('Only an admin can do that');
    return COMMANDS[name].call(this, args ?? {}, actor);
  }

  /** The Network settings as an admin sees them. Never includes password hashes. */
  view() {
    const { port, error } = this.remote;
    return {
      enabled: this.enabled,
      error,
      addresses: port ? lanAddresses().map((a) => `https://${a}:${port}/`) : [],
      fingerprint: port ? fingerprint(this.certificate()) : null,
      users: [LOCAL, ...this.users].map((u) => ({
        id: u.id, username: u.username, admin: u.admin === true, local: u.id === LOCAL_ID,
      })),
    };
  }

  _user(id) {
    if (id === LOCAL_ID) throw new Error('The Admin account cannot be changed');
    const user = this.users.find((u) => u.id === id);
    if (!user) throw new Error('Unknown user');
    return user;
  }

  _saveUsers() {
    this.store.save('users', this.users);
    this.emit('changed');
  }
}

const COMMANDS = {
  /** The addresses can change at any time, so the UI asks again when Settings opens. */
  getNetwork() {
    return this.view();
  },

  setRemoteAccess({ enabled }, actor) {
    if (!actor.local) throw new Error('Remote access can only be switched on or off at the computer running OpenDGLE');
    this.enabled = enabled === true;
    if (!this.enabled) this._signOut();
    this.store.save('network', { enabled: this.enabled });
    this.emit('changed');
  },

  async addUser({ username, password, admin }) {
    const name = cleanUsername(username);
    const secret = await hashPassword(checkPassword(password));
    if (this.users.some((u) => sameName(u.username, name))) throw new Error(`There is already a user called ${name}`);
    if (this.users.length >= MAX_USERS) throw new Error('There are too many users');
    this.users.push({ id: `u_${crypto.randomBytes(6).toString('hex')}`, username: name, admin: admin === true, ...secret });
    this._saveUsers();
  },

  /** Change whether a user is an admin, or their password. A new password signs them out. */
  async updateUser({ id, admin, password }) {
    this._user(id);
    const secret = password === undefined ? null : await hashPassword(checkPassword(password));
    const user = this._user(id); // may have been removed while hashing
    if (admin !== undefined) user.admin = admin === true;
    if (secret) {
      Object.assign(user, secret);
      this._signOut(id);
    }
    this._saveUsers();
  },

  removeUser({ id }) {
    const user = this._user(id);
    this.users = this.users.filter((u) => u !== user);
    this._signOut(id);
    this._saveUsers();
  },
};

module.exports = { Access, LOCAL };
