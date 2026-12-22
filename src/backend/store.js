'use strict';
// Tiny JSON file store. One file per key, written atomically.

const fs = require('node:fs');
const path = require('node:path');

class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this._timers = new Map();
    this._pending = new Map();
  }

  load(key, fallback) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, `${key}.json`), 'utf8'));
    } catch {
      return fallback;
    }
  }

  /** Debounced save. */
  save(key, data) {
    this._pending.set(key, data);
    if (this._timers.has(key)) return;
    this._timers.set(key, setTimeout(() => this._write(key), 400));
  }

  flush() {
    for (const key of [...this._pending.keys()]) this._write(key);
  }

  _write(key) {
    clearTimeout(this._timers.get(key));
    this._timers.delete(key);
    if (!this._pending.has(key)) return;
    const data = this._pending.get(key);
    this._pending.delete(key);
    const file = path.join(this.dir, `${key}.json`);
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      console.error(`[store] failed to write ${file}:`, err.message);
    }
  }
}

module.exports = { Store };
