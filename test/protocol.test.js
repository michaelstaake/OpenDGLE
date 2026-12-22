'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../src/backend/protocol');
const { PRESETS, frameAt, sanitize } = require('../src/backend/sensations');
const { Engine } = require('../src/backend/engine');
const { SimTransport } = require('../src/backend/sim-transport');
const { Store } = require('../src/backend/store');

const hex = (b) => b.toString('hex').toUpperCase();

test('B0 matches the examples in the official protocol doc', () => {
  assert.strictEqual(
    hex(P.buildB0({ a: { freq: [10, 10, 10, 10], int: [0, 10, 20, 30] } })),
    'B00000000A0A0A0A000A141E0000000000000065');
  assert.strictEqual(
    hex(P.buildB0({ modeA: P.MODE.INC, strengthA: 5, a: { freq: [10, 10, 10, 10], int: [0, 10, 20, 30] } })),
    'B00405000A0A0A0A000A141E0000000000000065');
  assert.strictEqual(
    hex(P.buildB0({ seq: 1, modeA: P.MODE.INC, strengthA: 10, a: { freq: [40, 60, 80, 100], int: [100, 90, 90, 90] } })),
    'B0140A00283C5064645A5A5A0000000000000065');
  assert.strictEqual(
    hex(P.buildB0({ a: { freq: [15, 15, 15, 15], int: [40, 50, 60, 70] }, b: { freq: [10, 10, 10, 10], int: [10, 10, 10, 10] } })),
    'B00000000F0F0F0F28323C460A0A0A0A0A0A0A0A');
});

test('period compression', () => {
  assert.strictEqual(P.encodePeriod(10), 10);
  assert.strictEqual(P.encodePeriod(100), 100);
  assert.strictEqual(P.encodePeriod(105), 101);
  assert.strictEqual(P.encodePeriod(600), 200);
  assert.strictEqual(P.encodePeriod(1000), 240);
  assert.strictEqual(P.encodeHz(100), 10);
  assert.strictEqual(P.encodeHz(1), 240);
});

test('BF and zero packets', () => {
  assert.strictEqual(hex(P.buildBF({ limitA: 50, limitB: 300 })), 'BF32C8A0A00000');
  assert.strictEqual(hex(P.buildZero()), 'B00F000000000000000000650000000000000065');
});

test('there are 10 valid presets and every frame is in range', () => {
  assert.strictEqual(PRESETS.length, 10);
  for (const p of PRESETS) {
    sanitize(p);
    for (let k = 0; k < p.points.length; k++) {
      const f = frameAt(p, k);
      for (const v of f.freq) assert.ok(v >= 10 && v <= 240, `${p.name} freq ${v}`);
      for (const v of f.int) assert.ok(v >= 0 && v <= 100, `${p.name} int ${v}`);
    }
  }
});

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendgle-test-'));
  const transport = new SimTransport();
  const engine = new Engine({ transport, store: new Store(dir) });
  transport.connected = true;
  transport.emit('status', { status: 'connected', name: 'sim', id: 'SIM' });
  const run = async (ticks) => {
    for (let k = 0; k < ticks; k++) { engine._tick(); await new Promise((r) => setTimeout(r, 35)); }
  };
  return { engine, transport, run };
}

test('engine: soft start, limit, stop', async () => {
  const { engine, transport, run } = rig();
  assert.strictEqual(transport.limits[0], 50, 'BF sent on connect with default limit');
  engine.command('setLimit', { channel: 'A', value: 30 });
  engine.command('setLevel', { channel: 'A', value: 100 });
  assert.strictEqual(engine.ch.A.level, 30, 'level is clamped to the limit');
  engine.command('play', { channel: 'A' });
  await run(3);
  assert.ok(transport.strength[0] > 0 && transport.strength[0] < 30, 'ramping up, not jumping');
  await run(25);
  assert.deepStrictEqual(transport.strength, [30, 0]);
  const last = transport.packets.at(-1);
  assert.notStrictEqual(last[11], 101, 'channel A carries waveform data');
  assert.strictEqual(last[19], 101, 'channel B is silent');
  engine.command('stopAll');
  await run(2);
  assert.deepStrictEqual(transport.strength, [0, 0]);
});

test('engine: auto-ramp timer raises the level up to the limit, then stops', async () => {
  const { engine, transport, run } = rig();
  engine.command('setLimit', { channel: 'B', value: 12 });
  engine.command('setLevel', { channel: 'B', value: 10 });
  engine.command('timerConfig', { durationSec: 4, mode: 'ramp', rampEverySec: 1, rampStep: 1, channels: { A: false, B: true } });
  engine.command('timerStart');
  await run(35);
  assert.strictEqual(engine.ch.B.level, 12, 'ramp stops at the limit');
  assert.strictEqual(transport.strength[1], 12);
  assert.strictEqual(engine.ch.A.playing, false);
  await run(8);
  assert.strictEqual(engine.timer.running, false);
  assert.strictEqual(engine.ch.B.playing, false);
  assert.deepStrictEqual(transport.strength, [0, 0]);
});

test('engine: losing the link stops playback', () => {
  const { engine, transport } = rig();
  engine.command('play', { channel: 'A' });
  transport.emit('status', { status: 'reconnecting' });
  assert.strictEqual(engine.ch.A.playing, false);
  transport.emit('status', { status: 'connected', name: 'sim', id: 'SIM' });
  assert.strictEqual(engine.ch.A.playing, false);
});
