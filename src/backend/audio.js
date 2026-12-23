'use strict';
// Live audio as a sensation. A capture source hands over one spectrum every
// 25 ms (the length of one device slice); this file turns it into loudness and
// pitch, and those into pulse intensity and pulse rate. Nothing is recorded:
// a spectrum is used for the slice it belongs to and then dropped.

const { clamp, encodeHz, SUBFRAMES } = require('./protocol');

// What a channel can listen to. Music carries less energy the higher you go,
// so the upper bands get a fixed boost (trim, dB) to land in the same range.
const BANDS = {
  all: { lo: 20, hi: 16000, trim: 0 },
  bass: { lo: 20, hi: 250, trim: 3 },
  mids: { lo: 250, hi: 2000, trim: 6 },
  treble: { lo: 2000, hi: 16000, trim: 9 },
};
const BARS = 48; // spectrum bars shown in the UI
const MAX_BOOST = 24; // sensitivity range, +/- dB
const FULL_DB = -14; // loudness (dB RMS) that gives 100 % at sensitivity 0
const RANGE_DB = 30; // 100 % down to 0 %
const SILENCE_DB = -120;
// Mean square of the Blackman window an AnalyserNode applies, halved because
// only the positive frequencies are summed.
const WINDOW_POWER = 0.3046 / 2;

const toDb = (power) => (power > 0 ? Math.max(SILENCE_DB, 10 * Math.log10(power)) : SILENCE_DB);

/**
 * bins: dB per FFT bin, 0 Hz up to half the sample rate (AnalyserNode output).
 * Returns { bands: { all: { db, pitch 0..1 }, ... }, spectrum: [0..100] }.
 */
function analyze(bins, sampleRate) {
  const binHz = sampleRate / 2 / bins.length;
  const power = Array.from(bins, (db) => (Number.isFinite(db) ? 10 ** (db / 10) : 0));

  const bands = {};
  for (const [name, { lo, hi }] of Object.entries(BANDS)) {
    const last = Math.min(power.length - 1, Math.floor(hi / binHz));
    let sum = 0, weight = 0, centre = 0;
    for (let k = Math.max(1, Math.ceil(lo / binHz)); k <= last; k++) {
      sum += power[k];
      const amp = Math.sqrt(power[k]);
      weight += amp;
      centre += amp * Math.log(k * binHz);
    }
    const pitch = weight > 0 ? (centre / weight - Math.log(lo)) / Math.log(hi / lo) : 0;
    bands[name] = { db: toDb(sum / WINDOW_POWER), pitch: clamp(pitch, 0, 1) };
  }

  const { lo, hi } = BANDS.all;
  const edge = (k) => lo * (hi / lo) ** (k / BARS);
  const spectrum = Array.from({ length: BARS }, (_, k) => {
    // The lowest bars are narrower than one bin, so always look at one at least.
    const from = Math.min(power.length - 1, Math.max(1, Math.round(edge(k) / binHz)));
    const to = Math.min(power.length, Math.max(from + 1, Math.round(edge(k + 1) / binHz)));
    let peak = 0;
    for (let b = from; b < to; b++) peak = Math.max(peak, power[b]);
    return Math.round(clamp(((toDb(peak) + 90) / 75) * 100, 0, 100));
  });
  return { bands, spectrum };
}

/** Loudness -> intensity, pitch -> pulse rate (10..100 Hz, eased so it does not jitter). */
function toPoint({ db, pitch }, band, sensitivity, prevHz = null) {
  const i = clamp(((db + BANDS[band].trim + sensitivity - FULL_DB) / RANGE_DB + 1) * 100, 0, 100);
  const hz = 10 * 10 ** pitch;
  if (prevHz == null) return { i, hz };
  return { i, hz: i > 0 ? prevHz + (hz - prevHz) * 0.25 : prevHz }; // hold the rate through silence
}

/** Fit however many points arrived since the last packet into its four slices, keeping peaks. */
function packPoints(points) {
  const freq = [], int = [];
  for (let k = 0; k < SUBFRAMES; k++) {
    const from = Math.floor((k * points.length) / SUBFRAMES);
    const to = Math.max(from + 1, Math.floor(((k + 1) * points.length) / SUBFRAMES));
    const p = points.slice(from, to).reduce((a, b) => (b.i > a.i ? b : a));
    freq.push(encodeHz(p.hz));
    int.push(Math.round(p.i));
  }
  return { freq, int };
}

module.exports = { BANDS, BARS, MAX_BOOST, analyze, toPoint, packPoints };
