'use strict';
// DG-LAB Pawprint wireless button sensor (1.1 and 2.0) Bluetooth protocol.
// Reference: dungeonlab-open/dglab-bluetooth-protocol, paw-prints/v1.1 and paw-prints/v2.
//
// Both models run in trigger mode 0x05 (button + motion), whose layout they share.
// They differ in how the end of a trigger is reported: 1.1 sends 5B, 2.0 only
// reports the trigger's parameter going back to 0 (5C). So the button is set up to
// jump to 255 when pressed and back to 0 when released.

const { clamp } = require('./protocol');

const EVENT = { BUTTON: 1, MOTION: 2 };
const COLORS = ['yellow', 'red', 'purple', 'blue', 'cyan', 'green']; // indicator values 1-6
const MOTIONS = ['off', 'move', 'tilt'];
const MAX_THRESHOLD = 400;
// Motion must last 0.1 s to count, and be over for 0.3 s to end.
const MOTION_DEBOUNCE = (3 << 5) | (1 << 2);

/** '1.1', '2.0', '1.0' (needs a firmware update) or null, from the Bluetooth name. */
function modelOf(name) {
  const n = String(name ?? '');
  if (n.startsWith('47L1203')) return '1.1';
  if (n.startsWith('47L1205')) return '2.0';
  if (n.startsWith('47L1201')) return '1.0';
  return null;
}

/** One protocol angle unit is 2 degrees; +-127 switches that side of the check off. */
const angle = (deg) => clamp(Math.trunc(deg / 2), -127, 127);

/**
 * The 17 byte 0x50 packet. Must be sent right after connecting or the Pawprint hangs up.
 * range: [xLo, xHi, yLo, yHi, zLo, zHi] in degrees, as measured by calibration.
 */
function buildConfig({ color = 1, motion = 'off', threshold = 60, tolerance = 15, range = null }) {
  const buf = Buffer.alloc(17);
  buf[0] = 0x50;
  buf[1] = clamp(color, 1, COLORS.length);
  buf[2] = 0x05;
  buf[3] = EVENT.BUTTON; // on 2.0 the upper bits stay 0: any slight press counts
  buf[6] = 255; // parameter drop on release
  buf[8] = 255; // parameter jump on press
  if (motion === 'move') {
    buf[4] = MOTION_DEBOUNCE;
    buf[9] = EVENT.MOTION;
    buf[10] = 1; // trigger above the threshold
    buf.writeUInt16BE(clamp(Math.round(threshold), 0, MAX_THRESHOLD), 11);
    buf[16] = 1;
  } else if (motion === 'tilt' && range) {
    buf[4] = MOTION_DEBOUNCE | 0b10;
    buf[9] = EVENT.MOTION;
    range.forEach((deg, k) => buf.writeInt8(angle(k % 2 ? deg + tolerance : deg - tolerance), 10 + k));
    buf[16] = 1;
  }
  return buf;
}

/** Measure the range of angles while it is held still: 3 s to get ready, then 10 s. */
const buildCalibrate = (model) => Buffer.from(model === '2.0' ? [0x60, 0x00] : [0x60]);

const FLASH_ON = Buffer.from([0x70, 0x07, 0x00, 0x02]); // white and off, fast
const FLASH_STOP = Buffer.from([0x70, 0x07, 0x00, 0x03]);
const LIGHTS_OFF = Buffer.from([0x70, 0x00]);

function parse(data) {
  const b = Buffer.from(data);
  if (b.length >= 4 && b[0] === 0x51) return { type: 'status', battery: b[3] <= 100 ? b[3] : null };
  if (b.length >= 4 && b[0] === 0x5a) return { type: 'start', event: b[2], param: b[3] };
  if (b.length >= 3 && b[0] === 0x5b) return { type: 'end', event: b[2] };
  if (b.length >= 4 && b[0] === 0x5c) return { type: 'param', event: b[2], param: b[3] };
  if (b.length >= 14 && b[0] === 0xf1 && b[1] === 0x61) {
    return { type: 'range', range: [0, 1, 2, 3, 4, 5].map((k) => b.readInt16BE(2 + 2 * k)) };
  }
  return { type: 'unknown', hex: b.toString('hex') };
}

module.exports = {
  EVENT, COLORS, MOTIONS, MAX_THRESHOLD, modelOf, buildConfig, buildCalibrate, FLASH_ON, FLASH_STOP, LIGHTS_OFF, parse,
};
