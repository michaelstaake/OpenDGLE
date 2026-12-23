'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const PP = require('../src/backend/pawprint-protocol');
const { Engine } = require('../src/backend/engine');
const { SimTransport } = require('../src/backend/sim-transport');
const { SimPawprints } = require('../src/backend/sim-pawprints');
const { Store } = require('../src/backend/store');

const { BUTTON, MOTION } = PP.EVENT;
const V1 = 'SIM:PAW:01', V2 = 'SIM:PAW:02';
const hex = (b) => b.toString('hex').toUpperCase();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('Pawprint packets follow the official layout', () => {
  assert.strictEqual(hex(PP.buildConfig({ color: 1 })), '500105010000FF00FF0000000000000000');
  // Same motion fields as the doc's acceleration example: event, "above", threshold 100.
  assert.strictEqual(hex(PP.buildConfig({ motion: 'move', threshold: 100 })), '500105016400FF00FF0201006400000001');
  const tilt = PP.buildConfig({ motion: 'tilt', tolerance: 10, range: [-20, 40, -60, 60, -127, 10] });
  assert.deepStrictEqual([...new Int8Array(tilt.subarray(10, 16))], [-15, 25, -35, 35, -68, 10]);
  assert.strictEqual(tilt[4] & 2, 2, 'angle submode');
  assert.strictEqual(PP.buildConfig({ motion: 'tilt', range: null })[9], 0, 'no motion trigger before a position is set');
  assert.deepStrictEqual(PP.parse(Buffer.from('F161FFEC0028FFC4003CFF81000A', 'hex')).range, [-20, 40, -60, 60, -127, 10]);
  assert.deepStrictEqual(PP.parse(Buffer.from('51010564', 'hex')), { type: 'status', battery: 100 });
  assert.strictEqual(PP.parse(Buffer.from('510105F0', 'hex')).battery, null, 'battery error code');
  assert.strictEqual(PP.parse(Buffer.from('5A', 'hex')).type, 'unknown');
});

async function rig(id = V1, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendgle-test-'))) {
  const transport = new SimTransport();
  const paws = new SimPawprints({ delay: 1 });
  const engine = new Engine({ transport, store: new Store(dir), pawprints: paws });
  transport.connected = true;
  transport.emit('status', { status: 'connected', name: 'sim', id: 'SIM' });
  engine.command('setSettings', { softStart: false });
  engine.command('setLevel', { channel: 'A', value: 10 });
  engine.command('pawScan');
  await wait(10);
  engine.command('pawSelect', { id });
  await wait(10);
  const p = engine.paw.items[0];
  return {
    engine, transport, paws, p, dir, A: engine.ch.A, B: engine.ch.B,
    ticks: (n) => { for (let k = 0; k < n; k++) engine._tick(); },
    rules: (rules, more = null) => {
      if (more) engine.command('pawSave', { pawprint: { ...p, ...more } });
      for (const { id: old } of [...p.rules]) engine.command('pawDeleteRule', { id: old });
      for (const rule of rules) engine.command('pawSaveRule', { pawprint: p.id, rule });
    },
    arm: () => engine.command('pawArm', { on: true }),
    press: (on = true) => paws.set(id, BUTTON, on),
    move: (on = true) => paws.set(id, MOTION, on),
  };
}

test('pairing remembers the Pawprint and configures it at once', async () => {
  const { engine, paws, p, dir } = await rig();
  assert.strictEqual(p.name, 'Pawprint 1');
  assert.strictEqual(paws.packets[0][0], 0x50);
  assert.strictEqual(engine.state().pawprints.live[V1].status, 'connected');
  assert.strictEqual(engine.state().pawprints.live[V1].battery, 76);
  engine.store.flush();

  const again = new SimPawprints({ delay: 1 });
  const next = new Engine({ transport: new SimTransport(), store: new Store(dir), pawprints: again });
  next.paw.start(true);
  await wait(10);
  assert.strictEqual(next.state().pawprints.live[V1].status, 'connected', 'reconnects by itself');
  assert.strictEqual(next.state().pawprints.armed, false, 'but always starts switched off');
  next.command('pawForget', { id: V1 });
  assert.strictEqual(next.paw.items.length, 0);
  assert.strictEqual(again.connected.size, 0);
  next.store.flush();
});

test('1.0 firmware is refused', async () => {
  const { engine, paws } = await rig();
  engine.command('pawScan');
  paws.emit('devices', [{ id: 'X', name: '47L120100' }]);
  assert.throws(() => engine.command('pawSelect', { id: 'X' }), /1\.0/);
});

for (const id of [V1, V2]) {
  test(`play while pressed, on model ${PP.modelOf(id === V1 ? '47L120300' : '47L120500')}`, async () => {
    const { rules, arm, press, ticks, A, B } = await rig(id);
    rules([{ trigger: 'press', action: 'play', channel: 'A', until: 'end' }]);
    press(); assert.strictEqual(A.playing, false, 'nothing starts while switched off');
    press(false);
    arm();
    press(); ticks(3);
    assert.deepStrictEqual([A.playing, A.out, B.playing], [true, 10, false]);
    press(false); ticks(1);
    assert.deepStrictEqual([A.playing, A.out], [false, 0]);
  });

  test(`motion starts and ends, on model ${id}`, async () => {
    const { rules, arm, move, ticks, A } = await rig(id);
    rules([
      { trigger: 'move', action: 'boost', channel: 'A', amount: 5, until: 'end' },
      { trigger: 'still', action: 'level', channel: 'A', amount: 2 },
    ], { motion: 'move' });
    arm();
    A.playing = true;
    move(); ticks(1);
    assert.deepStrictEqual([A.out, A.level], [15, 10]);
    move(false); ticks(5);
    assert.deepStrictEqual([A.out, A.level], [12, 12]);
  });
}

test('a channel that was already playing keeps playing after a hold', async () => {
  const { engine, rules, arm, press, ticks, A } = await rig();
  rules([{ trigger: 'press', action: 'play', channel: 'A', until: 'end' }]);
  arm();
  engine.command('play', { channel: 'A' });
  press(); ticks(2); press(false); ticks(2);
  assert.strictEqual(A.playing, true);
});

test('timed play and boost end by themselves and never pass the limit', async () => {
  const { engine, rules, arm, press, ticks, A } = await rig();
  engine.command('setLimit', { channel: 'A', value: 12 });
  rules([
    { trigger: 'press', action: 'play', channel: 'A', until: 'time', seconds: 1 },
    { trigger: 'press', action: 'boost', channel: 'A', amount: 50, until: 'time', seconds: 0.5 },
  ]);
  arm();
  press(); press(false);
  ticks(5); assert.strictEqual(A.out, 12);
  ticks(1); assert.strictEqual(A.out, 10);
  ticks(4); assert.strictEqual(A.playing, true);
  ticks(1); assert.strictEqual(A.playing, false);
});

test('press, double press and hold are told apart', async () => {
  const { engine, rules, arm, press, ticks, A } = await rig();
  rules([
    { trigger: 'press', action: 'level', channel: 'A', amount: 1 },
    { trigger: 'double', action: 'level', channel: 'A', amount: 10 },
    { trigger: 'hold', action: 'level', channel: 'A', amount: -5 },
  ]);
  arm();
  press(); ticks(1); press(false); ticks(8);
  assert.strictEqual(A.level, 11, 'single');
  press(); ticks(1); press(false); ticks(1); press(); ticks(1); press(false); ticks(12);
  assert.strictEqual(A.level, 21, 'double only');
  press(); ticks(12); press(false); ticks(8);
  assert.strictEqual(A.level, 16, 'hold only');
  engine.command('stopAll');
});

test('STOP ALL switches Pawprints off, and so does losing the Coyote', async () => {
  const { engine, transport, rules, arm, press, ticks, A } = await rig();
  rules([
    { trigger: 'press', action: 'play', channel: 'A', until: 'stopped' },
    { trigger: 'double', action: 'stopAll' },
  ]);
  arm();
  press(); press(false); ticks(6);
  assert.strictEqual(A.playing, true);
  engine.command('stopAll');
  press(); press(false); ticks(6);
  assert.strictEqual(A.playing, false);
  engine.command('play', { channel: 'A' });
  press(); press(false); press(); press(false); ticks(1);
  assert.strictEqual(A.playing, false, 'stopping works while switched off');
  arm();
  transport.emit('status', { status: 'reconnecting' });
  assert.strictEqual(engine.paw.armed, false);
  assert.throws(arm, /Connect the Coyote/);
});

test('losing, forgetting or editing a Pawprint lets go of what it held', async () => {
  for (const how of ['lose', 'forget', 'edit']) {
    const { engine, paws, rules, arm, press, ticks, A } = await rig();
    const rule = { trigger: 'press', action: 'play', channel: 'A', until: 'end' };
    rules([rule]);
    arm();
    press(); ticks(1);
    assert.strictEqual(A.playing, true);
    if (how === 'lose') paws.disconnect(V1);
    else if (how === 'forget') engine.command('pawForget', { id: V1 });
    else rules([]);
    assert.strictEqual(A.playing, false, how);
  }
});

test('setting a position turns it into a tilt trigger', async () => {
  const { engine, paws, p, rules } = await rig();
  rules([], { motion: 'tilt' });
  engine.command('pawCalibrate', { id: V1 });
  assert.strictEqual(engine.state().pawprints.live[V1].calibrating, true);
  await wait(30);
  assert.deepStrictEqual(p.range, [-20, 40, -60, 60, -127, 10]);
  assert.strictEqual(paws.packets.at(-1)[9], MOTION);
});

test('switching what plays, chance, and deleting what a rule uses', async () => {
  const { engine, p, rules, arm, press, A } = await rig();
  const { id } = engine.command('saveSensation', { sensation: { name: 'Mine', points: [{ hz: 10, i: 50 }] } });
  rules([
    { trigger: 'press', action: 'source', channel: 'both', source: { type: 'sensation', id } },
    { trigger: 'press', action: 'level', channel: 'A', amount: 5, chance: 50 },
  ]);
  arm();
  engine.rng = () => 0.9;
  press(); press(false);
  assert.deepStrictEqual([A.sensationId, engine.ch.B.sensationId, A.level], [id, id, 10]);
  engine.rng = () => 0.1;
  press();
  assert.strictEqual(A.level, 15);
  engine.command('deleteSensation', { id });
  assert.deepStrictEqual(p.rules.map((r) => r.action), ['level']);
  assert.throws(() => rules([{ trigger: 'release', action: 'play', channel: 'A', until: 'end' }]));
  assert.throws(() => rules([{ trigger: 'press', action: 'source', channel: 'A', source: { type: 'sensation', id } }]));
});

test('rules are edited in place, moved between Pawprints, and survive editing the Pawprint', async () => {
  const { engine, p, arm, press, ticks, A } = await rig();
  engine.command('pawScan');
  await wait(10);
  engine.command('pawSelect', { id: V2 });
  await wait(10);
  const other = engine.paw.items[1];
  const rule = { trigger: 'press', action: 'play', channel: 'A', until: 'end' };
  const { id } = engine.command('pawSaveRule', { pawprint: V1, rule });
  engine.command('pawSaveRule', { pawprint: V1, rule: { trigger: 'hold', action: 'stopAll' } });
  engine.command('pawSaveRule', { pawprint: V1, rule: { ...rule, id, channel: 'both' } });
  assert.deepStrictEqual(p.rules.map((r) => [r.trigger, r.channel]), [['press', 'both'], ['hold', undefined]]);

  engine.command('pawSave', { pawprint: { ...p, name: 'Left', rules: [] } });
  assert.strictEqual(p.name, 'Left');
  assert.strictEqual(p.rules.length, 2);

  arm();
  press(); ticks(1);
  assert.strictEqual(A.playing, true);
  engine.command('pawSaveRule', { pawprint: V2, rule: { ...rule, id } });
  assert.strictEqual(A.playing, false, 'lets go when moved');
  assert.deepStrictEqual([p.rules.length, other.rules.map((r) => r.id)], [1, [id]]);
  assert.throws(() => engine.command('pawDeleteRule', { id: 'nope' }));
});

test('disabling Pawprints features lets go, disconnects and is remembered', async () => {
  const { engine, paws, p, dir, rules, arm, press, ticks, A } = await rig();
  rules([{ trigger: 'press', action: 'play', channel: 'A', until: 'end' }]);
  arm();
  press(); ticks(1);
  engine.command('pawScan');
  engine.command('setSettings', { pawprintsDisabled: true });
  assert.strictEqual(A.playing, false);
  assert.strictEqual(paws.connected.size, 0);
  const { armed, scan, live } = engine.state().pawprints;
  assert.deepStrictEqual([armed, scan.active, live[V1].wanted, live[V1].status], [false, false, false, 'disconnected']);
  assert.throws(() => arm(), /disabled/);
  assert.throws(() => engine.command('pawScan'), /disabled/);
  engine.store.flush();

  const again = new SimPawprints({ delay: 1 });
  const next = new Engine({ transport: new SimTransport(), store: new Store(dir), pawprints: again });
  next.paw.start(true);
  await wait(10);
  assert.strictEqual(again.connected.size, 0, 'stays disconnected on launch');
  next.command('setSettings', { pawprintsDisabled: false });
  await wait(10);
  assert.strictEqual(next.state().pawprints.live[V1].status, 'connected');
  assert.strictEqual(next.state().pawprints.armed, false);
  assert.strictEqual(next.paw.items[0].rules.length, p.rules.length, 'rules are kept');
  next.store.flush();
});

test('folded sections are remembered', async () => {
  const { engine, dir } = await rig();
  assert.deepStrictEqual(engine.state().collapsed, []);
  engine.command('setCollapsed', { section: 'audio', collapsed: true });
  engine.store.flush();
  const next = new Engine({ transport: new SimTransport(), store: new Store(dir) });
  assert.deepStrictEqual(next.state().collapsed, ['audio']);
  next.command('setCollapsed', { section: 'audio', collapsed: false });
  assert.deepStrictEqual(next.state().collapsed, []);
  assert.throws(() => next.command('setCollapsed', { section: 'nope', collapsed: true }));
  next.store.flush();
});
