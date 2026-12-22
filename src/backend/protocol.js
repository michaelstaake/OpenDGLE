'use strict';
// DG-LAB Coyote 3.0 (V3) Bluetooth protocol.
// Reference: dungeonlab-open/dglab-bluetooth-protocol, coyote/v3.

const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;

const UUIDS = {
  service: uuid('180c'),
  write: uuid('150a'),
  notify: uuid('150b'),
  batteryService: uuid('180a'),
  battery: uuid('1500'),
};

const DEVICE_NAME_PREFIX = '47L121';
const MAX_STRENGTH = 200;
const TICK_MS = 100; // one B0 packet covers 100 ms
const SUBFRAMES = 4; // four 25 ms slices per packet

// Strength interpretation modes (2 bits per channel).
const MODE = { KEEP: 0b00, INC: 0b01, DEC: 0b10, SET: 0b11 };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Pulse rate in Hz -> pulse period in ms (the protocol's 10..1000 input range). */
function hzToPeriod(hz) {
  return clamp(Math.round(1000 / clamp(hz, 1, 100)), 10, 1000);
}

/** Compress a 10..1000 ms period into the protocol's 10..240 byte. */
function encodePeriod(period) {
  if (period >= 10 && period <= 100) return period;
  if (period >= 101 && period <= 600) return Math.floor((period - 100) / 5) + 100;
  if (period >= 601 && period <= 1000) return Math.floor((period - 600) / 10) + 200;
  return 10;
}

const encodeHz = (hz) => encodePeriod(hzToPeriod(hz));

/**
 * Build a 20 byte B0 packet.
 * a / b: { freq: [4 bytes 10..240], int: [4 values 0..100] } or null for "no output".
 * A null channel is sent with an out-of-range intensity so the device discards it.
 */
function buildB0({ seq = 0, modeA = MODE.KEEP, modeB = MODE.KEEP, strengthA = 0, strengthB = 0, a = null, b = null }) {
  const buf = Buffer.alloc(20);
  buf[0] = 0xb0;
  buf[1] = ((seq & 0x0f) << 4) | ((modeA & 0b11) << 2) | (modeB & 0b11);
  buf[2] = clamp(Math.round(strengthA), 0, MAX_STRENGTH);
  buf[3] = clamp(Math.round(strengthB), 0, MAX_STRENGTH);
  writeChannel(buf, 4, a);
  writeChannel(buf, 12, b);
  return buf;
}

function writeChannel(buf, offset, ch) {
  if (!ch) {
    buf.fill(0, offset, offset + 7);
    buf[offset + 7] = 101; // invalid on purpose: channel data is discarded
    return;
  }
  for (let k = 0; k < SUBFRAMES; k++) {
    buf[offset + k] = clamp(Math.round(ch.freq[k]), 10, 240);
    buf[offset + 4 + k] = clamp(Math.round(ch.int[k]), 0, 100);
  }
}

/** Packet that forces both channel strengths to zero with no waveform. */
function buildZero() {
  return buildB0({ seq: 0, modeA: MODE.SET, modeB: MODE.SET, strengthA: 0, strengthB: 0 });
}

/** BF: soft limits + balance parameters. Must be re-sent after every (re)connect. */
function buildBF({ limitA, limitB, freqBalanceA = 160, freqBalanceB = 160, intBalanceA = 0, intBalanceB = 0 }) {
  return Buffer.from([
    0xbf,
    clamp(Math.round(limitA), 0, MAX_STRENGTH),
    clamp(Math.round(limitB), 0, MAX_STRENGTH),
    clamp(Math.round(freqBalanceA), 0, 255),
    clamp(Math.round(freqBalanceB), 0, 255),
    clamp(Math.round(intBalanceA), 0, 255),
    clamp(Math.round(intBalanceB), 0, 255),
  ]);
}

function parseNotification(data) {
  const buf = Buffer.from(data);
  if (buf.length >= 4 && buf[0] === 0xb1) {
    return { type: 'strength', seq: buf[1], a: buf[2], b: buf[3] };
  }
  return { type: 'unknown', hex: buf.toString('hex') };
}

module.exports = {
  UUIDS, DEVICE_NAME_PREFIX, MAX_STRENGTH, TICK_MS, SUBFRAMES, MODE,
  clamp, hzToPeriod, encodePeriod, encodeHz, buildB0, buildZero, buildBF, parseNotification,
};
