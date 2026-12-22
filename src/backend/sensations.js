'use strict';
// A sensation is a looping list of points, one per 100 ms:
//   { id, name, builtin, smooth, points: [{ hz: 1..100, i: 0..100 }] }
// hz = pulse rate, i = pulse intensity (percent of the channel level).
// "smooth" interpolates between points across the four 25 ms slices of a packet.

const { clamp, encodeHz, SUBFRAMES } = require('./protocol');

const MAX_POINTS = 600; // 60 s

const round = (v) => Math.round(v);
const build = (n, fn) => Array.from({ length: n }, (_, k) => {
  const p = fn(k, k / n);
  return { hz: round(clamp(p.hz, 1, 100)), i: round(clamp(p.i, 0, 100)) };
});

const PRESETS = [
  {
    id: 'p_steady', name: 'Steady', smooth: false,
    points: build(10, () => ({ hz: 50, i: 100 })),
  },
  {
    id: 'p_pulse', name: 'Pulse', smooth: false,
    points: build(10, (k) => ({ hz: 60, i: k < 5 ? 100 : 0 })),
  },
  {
    id: 'p_wave', name: 'Wave', smooth: true,
    points: build(20, (k, t) => ({ hz: 50, i: 50 - 50 * Math.cos(2 * Math.PI * t) })),
  },
  {
    id: 'p_climb', name: 'Climb', smooth: true,
    points: build(40, (k, t) => (k < 34 ? { hz: 30 + 50 * (k / 34), i: 100 * (k / 33) } : { hz: 30, i: 0 })),
  },
  {
    id: 'p_heartbeat', name: 'Heartbeat', smooth: false,
    points: build(10, (k) => ({ hz: 40, i: k === 0 ? 100 : k === 1 ? 30 : k === 3 ? 80 : k === 4 ? 20 : 0 })),
  },
  {
    id: 'p_tap', name: 'Tap', smooth: false,
    points: build(4, (k) => ({ hz: 20, i: k === 0 ? 100 : 0 })),
  },
  {
    id: 'p_surge', name: 'Surge', smooth: true,
    points: build(60, (k, t) => ({ hz: 20 + 70 * Math.sin(Math.PI * t), i: 100 * Math.pow(Math.sin(Math.PI * t), 2) })),
  },
  {
    id: 'p_staircase', name: 'Staircase', smooth: false,
    points: build(30, (k) => ({ hz: 50, i: k < 25 ? 20 * (Math.floor(k / 5) + 1) : 0 })),
  },
  {
    id: 'p_flutter', name: 'Flutter', smooth: false,
    points: build(8, (k) => ({ hz: 100, i: k % 2 === 0 ? 100 : 35 })),
  },
  {
    id: 'p_tide', name: 'Tide', smooth: true,
    points: build(100, (k, t) => ({ hz: 55 - 40 * Math.cos(2 * Math.PI * t), i: 60 - 40 * Math.cos(2 * Math.PI * t) })),
  },
].map((p) => ({ ...p, builtin: true }));

/** Validate and normalise user-supplied sensation data. Throws on garbage. */
function sanitize(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid sensation');
  const name = String(input.name ?? '').trim().slice(0, 40);
  if (!name) throw new Error('A sensation needs a name');
  if (!Array.isArray(input.points) || input.points.length < 1) throw new Error('A sensation needs at least one point');
  if (input.points.length > MAX_POINTS) throw new Error(`A sensation can be at most ${MAX_POINTS / 10} seconds long`);
  const points = input.points.map((p) => {
    const hz = Number(p?.hz), i = Number(p?.i);
    if (!Number.isFinite(hz) || !Number.isFinite(i)) throw new Error('Invalid point in sensation');
    return { hz: round(clamp(hz, 1, 100)), i: round(clamp(i, 0, 100)) };
  });
  return { name, smooth: !!input.smooth, points };
}

/** The 4 x 25 ms slices to send for point `pos` of a sensation. */
function frameAt(sensation, pos) {
  const pts = sensation.points;
  const cur = pts[pos % pts.length];
  const next = pts[(pos + 1) % pts.length];
  const freq = [], int = [];
  for (let k = 0; k < SUBFRAMES; k++) {
    const t = sensation.smooth ? k / SUBFRAMES : 0;
    freq.push(encodeHz(cur.hz + (next.hz - cur.hz) * t));
    int.push(round(cur.i + (next.i - cur.i) * t));
  }
  return { freq, int };
}

module.exports = { PRESETS, MAX_POINTS, sanitize, frameAt };
