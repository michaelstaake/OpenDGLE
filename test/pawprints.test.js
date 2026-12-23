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
      for (const { id: old } of [...engine.paw.rules]) engine.command('pawDeleteRule', { id: old });
      for (const { trigger, chance, actions, ...action } of rules) {
        engine.command('pawSaveRule', { rule: { pawprints: [p.id], trigger, chance, actions: actions ?? [action] } });
      }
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
  const { engine, rules, arm, press, A } = await rig();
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
  assert.deepStrictEqual(engine.paw.rules.flatMap((r) => r.actions.map((a) => a.action)), ['level']);
  assert.throws(() => rules([{ trigger: 'release', action: 'play', channel: 'A', until: 'end' }]));
  assert.throws(() => rules([{ trigger: 'press', action: 'source', channel: 'A', source: { type: 'sensation', id } }]));
});

/** A rig with both Pawprints paired. */
async function rigTwo() {
  const r = await rig();
  r.engine.command('pawScan');
  await wait(10);
  r.engine.command('pawSelect', { id: V2 });
  await wait(10);
  return { ...r, press2: (on = true) => r.paws.set(V2, BUTTON, on) };
}

test('rules are edited in place, change Pawprints, and survive editing the Pawprint', async () => {
  const { engine, p, arm, press, ticks, A } = await rigTwo();
  const rule = { pawprints: [V1], trigger: 'press', actions: [{ action: 'play', channel: 'A', until: 'end' }] };
  const { id } = engine.command('pawSaveRule', { rule });
  engine.command('pawSaveRule', { rule: { pawprints: [V1], trigger: 'hold', actions: [{ action: 'stopAll' }] } });
  engine.command('pawSaveRule', { rule: { ...rule, id, actions: [{ ...rule.actions[0], channel: 'both' }] } });
  assert.deepStrictEqual(engine.paw.rules.map((r) => [r.trigger, r.actions[0].channel]), [['press', 'both'], ['hold', undefined]]);

  engine.command('pawSave', { pawprint: { ...p, name: 'Left' } });
  assert.strictEqual(p.name, 'Left');
  assert.strictEqual(engine.paw.rules.length, 2);

  arm();
  press(); ticks(1);
  assert.strictEqual(A.playing, true);
  engine.command('pawSaveRule', { rule: { ...rule, id, pawprints: [V2] } });
  assert.strictEqual(A.playing, false, 'lets go when changed');
  assert.deepStrictEqual(engine.paw.rules.map((r) => r.pawprints), [[V2], [V1]]);
  assert.throws(() => engine.command('pawDeleteRule', { id: 'nope' }));
  assert.throws(() => engine.command('pawSaveRule', { rule: { ...rule, pawprints: [] } }), /at least one Pawprint/);
  assert.throws(() => engine.command('pawSaveRule', { rule: { ...rule, pawprints: ['nope'] } }), /Unknown Pawprint/);
  assert.throws(() => engine.command('pawSaveRule', { rule: { ...rule, actions: [] } }), /something to do/);
});

test('any Pawprint of a rule sets it off, and it holds until the last one lets go', async () => {
  const { engine, arm, press, press2, ticks, A } = await rigTwo();
  engine.command('pawSaveRule', { rule: { pawprints: [V1, V2], trigger: 'press', actions: [{ action: 'play', channel: 'A', until: 'end' }] } });
  arm();
  press2(); ticks(1);
  assert.strictEqual(A.playing, true);
  press(); ticks(1);
  press2(false); ticks(5);
  assert.strictEqual(A.playing, true, 'the first one still holds it');
  press(false); ticks(1);
  assert.strictEqual(A.playing, false);
  engine.command('pawForget', { id: V1 });
  assert.deepStrictEqual(engine.paw.rules.map((r) => r.pawprints), [[V2]]);
  engine.command('pawForget', { id: V2 });
  assert.deepStrictEqual(engine.paw.rules, [], 'a rule goes with its last Pawprint');
});

test('a rule does all its actions, with one roll of the dice', async () => {
  const { engine, rules, arm, press, ticks, A, B } = await rig();
  rules([{
    trigger: 'press', chance: 50, actions: [
      { action: 'play', channel: 'A', until: 'end' },
      { action: 'boost', channel: 'A', amount: 3, until: 'end' },
      { action: 'boost', channel: 'A', amount: 4, until: 'end' },
      { action: 'level', channel: 'B', amount: 2 },
    ],
  }]);
  arm();
  const rolls = [0.1, 0.9];
  engine.rng = () => rolls.shift();
  press(); ticks(1);
  assert.deepStrictEqual([A.playing, A.out, B.level], [true, 17, 2]);
  press(false); ticks(1);
  assert.strictEqual(A.playing, false);
  press(); ticks(1);
  assert.deepStrictEqual([A.playing, B.level], [false, 2]);
});

test('stopping in a rule works while switched off and blocks what follows a stop everything', async () => {
  const { engine, rules, arm, press, ticks, A, B } = await rig();
  rules([
    { trigger: 'press', actions: [{ action: 'play', channel: 'B', until: 'stopped' }, { action: 'stop', channel: 'A' }] },
    { trigger: 'double', action: 'level', channel: 'B', amount: 1 },
  ]);
  engine.command('play', { channel: 'A' });
  press();
  assert.deepStrictEqual([A.playing, B.playing], [false, false], 'only the stop runs, without waiting for a double press');
  press(false); ticks(6);
  rules([{ trigger: 'press', actions: [{ action: 'stopAll' }, { action: 'play', channel: 'B', until: 'stopped' }] }]);
  arm();
  press(); ticks(1);
  assert.deepStrictEqual([engine.paw.armed, B.playing], [false, false]);
});

test('rules saved by older versions are carried over once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendgle-test-'));
  const old = { id: 'r_0123456789ab', trigger: 'press', action: 'boost', chance: 40, channel: 'B', until: 'time', seconds: 2, amount: 6 };
  const store = new Store(dir);
  store.save('pawprints', [{ id: V1, device: '47L120300', name: 'Left', color: 2, motion: 'off', threshold: 60, tolerance: 15, range: null, rules: [old] }]);
  store.flush();
  const expected = [{
    id: old.id, pawprints: [V1], trigger: 'press', chance: 40, actions: [{ action: 'boost', channel: 'B', until: 'time', seconds: 2, amount: 6 }],
  }];
  for (let launch = 0; launch < 2; launch++) {
    const { paw } = new Engine({ transport: new SimTransport(), store: new Store(dir), pawprints: new SimPawprints({ delay: 1 }) });
    assert.deepStrictEqual(paw.rules, expected);
    assert.deepStrictEqual([paw.items[0].name, paw.items[0].rules], ['Left', undefined]);
    paw.store.flush();
  }
});

test('hiding Pawprints features lets go, disconnects and is remembered', async () => {
  const { engine, paws, dir, rules, arm, press, ticks, A } = await rig();
  rules([{ trigger: 'press', action: 'play', channel: 'A', until: 'end' }]);
  arm();
  press(); ticks(1);
  engine.command('pawScan');
  engine.command('setSettings', { pawprintsDisabled: true });
  assert.strictEqual(A.playing, false);
  assert.strictEqual(paws.connected.size, 0);
  const { armed, scan, live } = engine.state().pawprints;
  assert.deepStrictEqual([armed, scan.active, live[V1].wanted, live[V1].status], [false, false, false, 'disconnected']);
  assert.throws(() => arm(), /hidden in Settings/);
  assert.throws(() => engine.command('pawScan'), /hidden in Settings/);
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
  assert.deepStrictEqual(next.paw.rules, engine.paw.rules, 'rules are kept');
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
