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
const { EventEmitter } = require('node:events');
const { analyze, toPoint, packPoints } = require('../src/backend/audio');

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

function rig(audioSource = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendgle-test-'));
  const transport = new SimTransport();
  const engine = new Engine({ transport, store: new Store(dir), audioSource });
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

test('engine: auto-ramp by section raises each channel when its own section starts over', () => {
  const { engine } = rig();
  const { id } = engine.command('saveTimeline', { timeline: { name: 'T', steps: [
    { sensationId: 'p_tap', durationSec: 1 }, { sensationId: 'p_wave', durationSec: 1.5 },
  ] } });
  engine.command('setSource', { channel: 'A', type: 'timeline', id });
  engine.command('setSource', { channel: 'B', type: 'sensation', id: 'p_pulse' }); // 1 s loop
  engine.command('setLimit', { channel: 'B', value: 4 });
  engine.command('timerConfig', { durationSec: 0, mode: 'ramp', rampBy: 'section', rampEverySec: 1, rampStep: 2, channels: { A: true, B: true } });
  engine.command('timerStart');
  const levels = () => [engine.ch.A.level, engine.ch.B.level];
  const ticks = (n) => { for (let k = 0; k < n; k++) engine._tick(); };
  ticks(10); assert.deepStrictEqual(levels(), [0, 0]);
  ticks(1); assert.deepStrictEqual(levels(), [0, 2]);
  ticks(14); assert.deepStrictEqual(levels(), [0, 4]);
  ticks(1); assert.deepStrictEqual(levels(), [2, 4], 'timeline repeated');
  ticks(25); assert.deepStrictEqual(levels(), [4, 4], 'B stays at its limit');

  engine.command('setSource', { channel: 'A', type: 'random' });
  engine.command('setRandom', { channel: 'A', pool: 'sensations', minSec: 2, maxSec: 2 });
  ticks(20); assert.strictEqual(engine.ch.A.level, 4, 'sensation loops within a pick do not ramp');
  ticks(1); assert.strictEqual(engine.ch.A.level, 6);
  engine.command('timerStop');
  engine.command('play', { channel: 'A' });
  ticks(50); assert.strictEqual(engine.ch.A.level, 6, 'no ramp outside a session');
  assert.throws(() => engine.command('timerConfig', { rampBy: 'nope' }));
});

test('engine: losing the link stops playback', () => {
  const { engine, transport } = rig();
  engine.command('play', { channel: 'A' });
  transport.emit('status', { status: 'reconnecting' });
  assert.strictEqual(engine.ch.A.playing, false);
  transport.emit('status', { status: 'connected', name: 'sim', id: 'SIM' });
  assert.strictEqual(engine.ch.A.playing, false);
});

test('engine: a timeline plays its steps in order and loops', async () => {
  const { engine } = rig();
  const { id } = engine.command('saveTimeline', { timeline: { name: 'T', steps: [
    { sensationId: 'p_tap', durationSec: 0.3 },
    { sensationId: 'p_wave', durationSec: 0.2 },
    { sensationId: 'p_tap', durationSec: 0.1 },
  ] } });
  engine.command('setSource', { channel: 'A', type: 'timeline', id });
  engine.command('play', { channel: 'A' });
  const seen = [];
  for (let k = 0; k < 8; k++) { engine._tick(); seen.push(`${engine.state().channels.A.now.step}:${engine.state().channels.A.now.sensationId}`); }
  assert.deepStrictEqual(seen, [
    '0:p_tap', '0:p_tap', '0:p_tap', '1:p_wave', '1:p_wave', '2:p_tap', '0:p_tap', '0:p_tap',
  ]);
  assert.throws(() => engine.command('saveTimeline', { timeline: { name: 'X', steps: [{ sensationId: 'nope', durationSec: 1 }] } }));
  engine.command('deleteTimeline', { id });
  assert.strictEqual(engine.ch.A.playing, false);
  assert.strictEqual(engine.ch.A.mode, 'sensation');
});

test('engine: deleting a sensation removes it from timelines', () => {
  const { engine } = rig();
  const custom = engine.command('saveSensation', { sensation: { name: 'Mine', points: [{ hz: 10, i: 50 }] } });
  const both = engine.command('saveTimeline', { timeline: { name: 'Both', steps: [
    { sensationId: custom.id, durationSec: 1 }, { sensationId: 'p_tap', durationSec: 1 }, { sensationId: custom.id, durationSec: 2 },
  ] } });
  const only = engine.command('saveTimeline', { timeline: { name: 'Only', steps: [{ sensationId: custom.id, durationSec: 1 }] } });
  engine.command('deleteSensation', { id: custom.id });
  assert.deepStrictEqual(engine._timeline(both.id).steps, [{ sensationId: 'p_tap', durationSec: 1 }]);
  assert.strictEqual(engine._timeline(only.id), null);
});

test('engine: random picks sensations, timelines or both, without immediate repeats', () => {
  const { engine } = rig();
  const tl = engine.command('saveTimeline', { timeline: { name: 'T', steps: [
    { sensationId: 'p_tap', durationSec: 0.2 }, { sensationId: 'p_wave', durationSec: 0.2 },
  ] } });
  engine.command('setSource', { channel: 'A', type: 'random' });
  const collect = (pool, ticks) => {
    engine.command('setRandom', { channel: 'A', pool, minSec: 1, maxSec: 2 });
    engine.command('stop', { channel: 'A' });
    engine.command('play', { channel: 'A' });
    const segs = [];
    for (let k = 0; k < ticks; k++) {
      engine._tick();
      const now = engine.state().channels.A.now;
      if (now.elapsed === 1) segs.push(now);
    }
    return segs;
  };
  const sens = collect('sensations', 400);
  assert.ok(sens.length >= 20 && sens.length <= 40, 'each pick lasts 1-2 s');
  assert.ok(sens.every((s) => s.timelineId === null));
  assert.ok(sens.every((s, k) => k === 0 || s.sensationId !== sens[k - 1].sensationId), 'no immediate repeats');
  assert.ok(new Set(sens.map((s) => s.sensationId)).size > 3);

  const tls = collect('timelines', 40);
  assert.ok(tls.every((s) => s.timelineId === tl.id));
  assert.deepStrictEqual(tls.slice(0, 4).map((s) => s.step), [0, 1, 0, 1]);

  const both = collect('both', 600);
  assert.ok(both.some((s) => s.timelineId === tl.id) && both.some((s) => s.timelineId === null));

  engine.command('deleteTimeline', { id: tl.id });
  assert.ok(collect('timelines', 30).every((s) => s.timelineId === null), 'falls back to sensations');
  assert.deepStrictEqual(engine.ch.A.random, { pool: 'timelines', minSec: 1, maxSec: 2 });
});

/** Spectrum of a single tone, as an AnalyserNode would report it. */
function tone(hz, db) {
  const bins = new Float32Array(1024).fill(-Infinity);
  bins[Math.round(hz / (48000 / 2048))] = db;
  return bins;
}

test('audio: loudness and pitch land in the right band', () => {
  const low = analyze(tone(100, -20), 48000), high = analyze(tone(5000, -20), 48000);
  assert.ok(low.bands.bass.db > -20 && low.bands.treble.db === -120);
  assert.ok(high.bands.treble.db > -20 && high.bands.bass.db === -120);
  assert.ok(high.bands.all.pitch > low.bands.all.pitch);
  assert.ok(low.spectrum.indexOf(Math.max(...low.spectrum)) < high.spectrum.indexOf(Math.max(...high.spectrum)));
  assert.strictEqual(toPoint({ db: -120, pitch: 0 }, 'all', 24).i, 0, 'silence is silent at any sensitivity');
  assert.strictEqual(toPoint({ db: 0, pitch: 1 }, 'all', 24).i, 100);
  assert.ok(toPoint({ db: -30, pitch: 0 }, 'all', 6).i > toPoint({ db: -30, pitch: 0 }, 'all', 0).i);
  const pts = [5, 90, 10, 20, 30].map((i) => ({ i, hz: 50 }));
  assert.ok(packPoints(pts).int.includes(90), 'a short peak survives');
  assert.deepStrictEqual(packPoints([{ i: 40, hz: 50 }]).int, [40, 40, 40, 40]);
});

test('engine: live audio drives the waveform, goes quiet when it stops, and is only on while used', () => {
  const source = new EventEmitter();
  const calls = [];
  source.start = () => { calls.push('start'); source.emit('status', { status: 'listening' }); };
  source.stop = () => { calls.push('stop'); source.emit('status', { status: 'off' }); };
  const { engine, transport } = rig(source);
  engine.command('setLevel', { channel: 'A', value: 10 });
  engine.command('setSource', { channel: 'A', type: 'audio' });
  engine.command('setAudio', { channel: 'A', band: 'bass' });
  engine.command('play', { channel: 'A' });
  assert.deepStrictEqual(calls, ['start']);

  const sent = (hz, db) => {
    for (let k = 0; k < 4; k++) source.emit('spectrum', tone(hz, db), 48000);
    engine._tick();
    return [...transport.packets.at(-1).subarray(8, 12)];
  };
  assert.deepStrictEqual(sent(100, -10), [100, 100, 100, 100]);
  assert.deepStrictEqual(sent(5000, -10), [0, 0, 0, 0], 'treble is ignored on bass');
  sent(100, -10);
  for (let k = 0; k < 3; k++) engine._tick();
  assert.strictEqual(transport.packets.at(-1)[11], 101, 'no output once the audio stops arriving');
  assert.strictEqual(engine.ch.A.playing, true);

  engine.command('setSource', { channel: 'A', type: 'sensation', id: 'p_tap' });
  assert.deepStrictEqual(calls, ['start', 'stop']);
  assert.throws(() => engine.command('setAudio', { channel: 'A', band: 'nope' }));
  assert.throws(() => rig().engine.command('setSource', { channel: 'A', type: 'audio' }));
});
