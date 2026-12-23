// Personal neutral baseline from the opening seconds of a scan.
import { finite, median, mad, quantile, circularMedian, wrap180 } from './math.js';
import { METRICS } from './measurement.js';

/** Metrics whose neutral position is meaningful to subtract, and how much wobble is still "still". */
const LIMITS = {
  db: 8, headTilt: 5, headYaw: 6, headPitch: 6, irisOffset: 0.08, irisVertical: 0.08, eyeOpen: 0.08,
  mouthOpen: 0.05, mouthWidth: 0.06, smile: 0.15, jaw: 0.1, shoulderTilt: 5, shoulderYaw: 12, torsoTilt: 5,
  leftFoot: 12, rightFoot: 12,
};
const FLOOR = Object.fromEntries(METRICS.map(m => [m.key, m.floor ?? 1])), CIRC = new Set(METRICS.filter(m => m.circular).map(m => m.key));

export class Calibrator {
  constructor({ from = 0.5, to = 5, minSamples = 5 } = {}) { Object.assign(this, { from, to, minSamples }); this.rows = []; this.result = null; }
  add(row) {
    if (this.result) return;
    if (row.t >= this.from && row.t < this.to) this.rows.push(row);
    if (row.t >= this.to) this.finish();
  }
  finish() {
    if (this.result) return this.result;
    this.result = {};
    for (const [key, limit] of Object.entries(LIMITS)) {
      // Shaky readings must not define someone's neutral position.
      const v = this.rows.filter(r => (r.q?.[key] ?? 1) >= 0.5).map(r => r[key]).filter(finite);
      if (v.length < this.minSamples) { this.result[key] = { status: 'insufficient', n: v.length }; continue; }
      const centre = CIRC.has(key) ? circularMedian(v) : median(v);
      if (centre === null) { this.result[key] = { status: 'unstable', n: v.length }; continue; }
      const d = v.map(x => CIRC.has(key) ? wrap180(x - centre) : x - centre);
      // MAD alone is 0 for a head swinging between two positions, so the 10-90% range is checked as well.
      const spread = Math.max(1.4826 * mad(d, 0), (quantile(d, 0.9) - quantile(d, 0.1)) / 2.56);
      // Small spread is not enough: someone still settling drifts steadily from start to end.
      const half = d.length >> 1, drift = Math.abs(median(d.slice(half)) - median(d.slice(0, half)));
      this.result[key] = spread > limit ? { status: 'unstable', n: v.length, spread } : drift > limit ? { status: 'drifting', n: v.length, drift }
        : { status: 'ready', n: v.length, centre, spread, scale: Math.max(spread, FLOOR[key]) };
    }
    this.rows = [];
    return this.result;
  }
  /** Change from the personal neutral, or null when that metric has no usable baseline. */
  delta(key, value) {
    const b = this.result?.[key];
    if (b?.status !== 'ready' || !finite(value)) return null;
    return CIRC.has(key) ? wrap180(value - b.centre) : value - b.centre;
  }
  counts() {
    const c = { ready: 0, unstable: 0, drifting: 0, insufficient: 0 };
    for (const b of Object.values(this.result || {})) c[b.status]++;
    return c;
  }
}
