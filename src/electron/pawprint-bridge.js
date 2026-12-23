'use strict';
// Runs in a hidden window and holds the Bluetooth links to the Pawprints. It only
// relays bytes; pawprint-transport.js decides what to look for and connect to.

const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;
const SERVICE = uuid('180c');
const WRITE = uuid('150a');
const NOTIFY = uuid('150b');
const CONNECT_TIMEOUT_MS = 20000;

const links = new Map(); // Web Bluetooth device id -> { device, writes, onDrop, ready }

/** Look for Pawprints until one is chosen. Resolves with { key, name }, { error } or null when cancelled. */
async function pick() {
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: '47L120' }], optionalServices: [SERVICE],
    });
    drop(device.id);
    links.set(device.id, { device, writes: Promise.resolve(), onDrop: null, ready: null });
    return { key: device.id, name: device.name ?? null };
  } catch (err) {
    return err.name === 'NotFoundError' || err.name === 'AbortError' ? null : { error: err.message };
  }
}

/** Resolves with null once connected, or with an error message. */
async function connect(key) {
  const link = links.get(key);
  if (!link) return 'it is gone';
  let timer;
  try {
    await Promise.race([
      open(key, link),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer')), CONNECT_TIMEOUT_MS); }),
    ]);
    return null;
  } catch (err) {
    drop(key);
    return err.message;
  } finally {
    clearTimeout(timer);
  }
}

async function open(key, link) {
  const { device } = link;
  const server = await device.gatt.connect();
  const service = await server.getPrimaryService(SERVICE);
  const write = await service.getCharacteristic(WRITE);
  const notify = await service.getCharacteristic(NOTIFY);
  link.notify = notify;
  link.onNotify = (e) => {
    const v = e.target.value;
    window.host.emit({ type: 'notify', key, bytes: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) });
  };
  notify.addEventListener('characteristicvaluechanged', link.onNotify);
  await notify.startNotifications();
  if (links.get(key) !== link) throw new Error('cancelled');
  link.onDrop = () => { drop(key); window.host.emit({ type: 'dropped', key }); };
  device.addEventListener('gattserverdisconnected', link.onDrop);
  if (!device.gatt.connected) throw new Error('the connection dropped');
  link.ready = write;
}

function drop(key) {
  const link = links.get(key);
  if (!link) return;
  links.delete(key);
  if (link.onDrop) link.device.removeEventListener('gattserverdisconnected', link.onDrop);
  if (link.onNotify) link.notify.removeEventListener('characteristicvaluechanged', link.onNotify);
  link.device.gatt.disconnect();
}

// Pawprint commands are few and each one matters, so they are queued and never dropped.
window.host.onWrite(({ key, bytes }) => {
  const link = links.get(key);
  if (!link?.ready) return;
  const data = new Uint8Array(bytes);
  link.writes = link.writes
    .then(() => (link.ready.properties.writeWithoutResponse
      ? link.ready.writeValueWithoutResponse(data) : link.ready.writeValueWithResponse(data)))
    .catch(() => { /* link dropped mid-write; onDrop deals with it */ });
});

window.bridge = { pick, connect, drop };
window.host.emit({ type: 'ready' });
