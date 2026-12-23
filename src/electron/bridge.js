'use strict';
// Runs in a hidden window. Chromium's Web Bluetooth stack does the actual
// talking to the Coyote; this page only relays bytes to and from the backend.

const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;
const SERVICE = uuid('180c');
const WRITE = uuid('150a');
const NOTIFY = uuid('150b');
const BATTERY_SERVICE = uuid('180a');
const BATTERY = uuid('1500');

const RECONNECT_DELAY_MS = 2500;
const RECONNECT_ATTEMPTS = 60;
const BATTERY_POLL_MS = 60000;

let device = null;
let writeChar = null;
let wantConnected = false;
let generation = 0;
let busy = false;
let queued = null;
let batteryTimer = null;

const emit = (evt) => window.host.emit(evt);
const status = (s, extra = {}) => emit({
  type: 'status', status: s, name: device?.name ?? null, id: device?.id ?? null, ...extra,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dropDevice() {
  wantConnected = false;
  writeChar = null;
  clearInterval(batteryTimer);
  if (device) {
    device.removeEventListener('gattserverdisconnected', onDisconnected);
    try { device.gatt.disconnect(); } catch { /* already gone */ }
  }
  device = null;
}

async function request(showAll) {
  const gen = ++generation;
  dropDevice();
  status('scanning');
  const optionalServices = [SERVICE, BATTERY_SERVICE];
  let picked;
  try {
    picked = await navigator.bluetooth.requestDevice(showAll
      ? { acceptAllDevices: true, optionalServices }
      : { filters: [{ namePrefix: '47L121' }], optionalServices });
  } catch (err) {
    if (gen !== generation) return; // superseded by a newer scan
    const cancelled = err.name === 'NotFoundError' || err.name === 'AbortError';
    status('disconnected', cancelled ? {} : { error: err.message });
    return;
  }
  if (gen !== generation) return;
  device = picked;
  device.addEventListener('gattserverdisconnected', onDisconnected);
  wantConnected = true;
  try {
    await connect(gen);
  } catch (err) {
    if (gen !== generation) return;
    const message = err.message;
    dropDevice();
    status('disconnected', { error: `Could not connect: ${message}` });
  }
}

async function connect(gen) {
  status('connecting');
  const server = await device.gatt.connect();
  const service = await server.getPrimaryService(SERVICE);
  const w = await service.getCharacteristic(WRITE);
  const n = await service.getCharacteristic(NOTIFY);
  n.addEventListener('characteristicvaluechanged', (e) => {
    const v = e.target.value;
    emit({ type: 'notify', bytes: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) });
  });
  await n.startNotifications();
  if (gen !== generation || !wantConnected) return;
  writeChar = w;
  busy = false;
  queued = null;
  status('connected');
  watchBattery(server, w).catch(() => { /* battery is optional */ });
}

async function watchBattery(server, link) {
  const service = await server.getPrimaryService(BATTERY_SERVICE);
  const c = await service.getCharacteristic(BATTERY);
  // Reads and notifications both arrive through this event.
  c.addEventListener('characteristicvaluechanged', (e) => {
    if (writeChar === link && e.target.value.byteLength) emit({ type: 'battery', value: e.target.value.getUint8(0) });
  });
  try { await c.startNotifications(); } catch { /* the polling below still works */ }
  // The first value can be an old one and notifications may never come, so keep asking.
  const read = () => c.readValue().catch(() => { /* try again next time */ });
  if (writeChar !== link) return; // disconnected meanwhile
  clearInterval(batteryTimer);
  batteryTimer = setInterval(read, BATTERY_POLL_MS);
  await read();
}

async function onDisconnected() {
  writeChar = null;
  clearInterval(batteryTimer);
  if (!wantConnected) return;
  const gen = generation;
  // The Coyote powers down when idle; keep trying so it comes back by itself
  // when it is switched on again.
  for (let attempt = 1; attempt <= RECONNECT_ATTEMPTS; attempt++) {
    status('reconnecting');
    await sleep(RECONNECT_DELAY_MS);
    if (gen !== generation || !wantConnected) return;
    try {
      await connect(gen);
      return;
    } catch { /* retry */ }
  }
  if (gen !== generation) return;
  dropDevice();
  status('disconnected', { error: 'Lost the connection to the device' });
}

function disconnect() {
  generation++;
  dropDevice();
  status('disconnected');
}

async function write(bytes) {
  if (!writeChar) return;
  // BF (limits) must never be dropped; B0 frames are only worth sending fresh.
  if (busy) {
    if (bytes[0] === 0xbf || !queued || queued[0] !== 0xbf) queued = bytes;
    return;
  }
  busy = true;
  try {
    const data = new Uint8Array(bytes);
    if (writeChar.properties.writeWithoutResponse) await writeChar.writeValueWithoutResponse(data);
    else await writeChar.writeValueWithResponse(data);
  } catch { /* link dropped mid-write; the disconnect handler deals with it */ }
  busy = false;
  if (queued) {
    const next = queued;
    queued = null;
    write(next);
  }
}

window.host.onWrite(write);
window.bridge = { request, disconnect };
emit({ type: 'ready' });
