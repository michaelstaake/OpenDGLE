'use strict';
// A timeline strings sensations together:
//   { id, name, steps: [{ sensationId, durationSec }] }
// Each step loops its sensation for durationSec, then the next step starts.
// The same sensation can appear any number of times. The timeline itself loops.

const { clamp } = require('./protocol');

const MAX_STEPS = 100;
const MAX_STEP_SEC = 600;
const RANDOM_POOLS = ['sensations', 'timelines', 'both'];
const DEFAULT_RANDOM = { pool: 'both', minSec: 5, maxSec: 20 };

const tenth = (v) => Math.round(v * 10) / 10;

/** Validate and normalise user-supplied timeline data. Throws on garbage. */
function sanitizeTimeline(input, hasSensation) {
  if (!input || typeof input !== 'object') throw new Error('Invalid timeline');
  const name = String(input.name ?? '').trim().slice(0, 40);
  if (!name) throw new Error('A timeline needs a name');
  if (!Array.isArray(input.steps) || input.steps.length < 1) throw new Error('A timeline needs at least one step');
  if (input.steps.length > MAX_STEPS) throw new Error(`A timeline can have at most ${MAX_STEPS} steps`);
  const steps = input.steps.map((s) => {
    const durationSec = Number(s?.durationSec);
    if (!hasSensation(s?.sensationId)) throw new Error('A timeline step uses a sensation that no longer exists');
    if (!Number.isFinite(durationSec)) throw new Error('Invalid step duration');
    return { sensationId: s.sensationId, durationSec: tenth(clamp(durationSec, 0.1, MAX_STEP_SEC)) };
  });
  return { name, steps };
}

/** Normalise the "random" options of a channel, falling back to `base` per field. */
function cleanRandom(input, base = DEFAULT_RANDOM) {
  const num = (v, fallback) => (Number.isFinite(Number(v)) && v != null ? Number(v) : fallback);
  const pool = RANDOM_POOLS.includes(input?.pool) ? input.pool : base.pool;
  const minSec = Math.round(clamp(num(input?.minSec, base.minSec), 1, MAX_STEP_SEC));
  const maxSec = Math.round(clamp(num(input?.maxSec, base.maxSec), 1, MAX_STEP_SEC));
  return { pool, minSec: Math.min(minSec, maxSec), maxSec: Math.max(minSec, maxSec) };
}

module.exports = { MAX_STEPS, MAX_STEP_SEC, RANDOM_POOLS, DEFAULT_RANDOM, sanitizeTimeline, cleanRandom };
