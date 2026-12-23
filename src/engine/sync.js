// Puts sound and pictures on one clock.
import { finite, median } from './math.js';

/** Recent microphone audio, addressable by scan time. Kept in memory only, a few seconds long. */
export class AudioHistory {
  constructor(rate, seconds = 3) { this.rate = rate; this.data = new Float32Array(Math.ceil(rate * seconds)); this.end = null; this.held = 0; }
  /** `time` = scan time of the first sample. A jump in time clears the history so nothing is read across a gap. */
  push(samples, time) {
    if (this.end !== null && Math.abs(time - this.end) > 0.02) this.held = 0;
    const n = this.data.length; if (samples.length >= n) { this.data.set(samples.subarray(samples.length - n)); this.held = n; }
    else { this.data.copyWithin(0, samples.length); this.data.set(samples, n - samples.length); this.held = Math.min(n, this.held + samples.length); }
    this.end = time + samples.length / this.rate;
  }
  /** `count` samples centred on `time`, or null when that moment is not (or not yet) available. */
  around(time, count) {
    if (this.end === null) return null;
    const stop = this.data.length - Math.round((this.end - time) * this.rate) + (count >> 1), start = stop - count;
    return stop > this.data.length || start < this.data.length - this.held ? null : this.data.subarray(start, stop);
  }
}

/** Loudness curve: one value per 20 ms on the scan clock. */
export class LevelCurve {
  constructor(rate, step = 0.02) { this.rate = rate; this.step = step; this.points = []; this.sum = 0; this.n = 0; this.bin = null; }
  push(samples, time) {
    for (let i = 0; i < samples.length; i++) {
      const b = Math.floor((time + i / this.rate) / this.step);
      if (b !== this.bin) { if (this.n) this.points.push({ t: (this.bin + 0.5) * this.step, v: Math.sqrt(this.sum / this.n) }); this.bin = b; this.sum = 0; this.n = 0; }
      this.sum += samples[i] ** 2; this.n++;
    }
    if (this.points.length > 3500) this.points.splice(0, 500);
  }
}

/**
 * Delay between mouth movement and sound, from the scan itself. Positive = sound arrives after the mouth moves.
 * Returns null unless there is enough movement and one clear answer. Reported, never silently applied.
 */
export function estimateLag(level, mouth, { max = 0.4, step = 0.02 } = {}) {
  const v = mouth.filter(p => finite(p.v)); if (v.length < 30 || level.length < 100) return null;
  const from = Math.max(v[0].t, level[0].t) + max, to = Math.min(v[v.length - 1].t, level[level.length - 1].t) - max; if (to - from < 3) return null;
  const n = Math.floor((to - from) / step), k = Math.round(max / step);
  const series = (p, a, count) => { const out = new Float32Array(count); let i = 0; for (let j = 0; j < count; j++) { const t = a + j * step; while (i < p.length - 2 && p[i + 1].t < t) i++; const q = p[i], r = p[i + 1], gap = r.t - q.t; out[j] = gap > 0.35 ? NaN : q.v + (r.v - q.v) * Math.min(1, Math.max(0, (t - q.t) / gap)); } return out; };
  // Remove slow drift so the match rests on individual openings, not on one long loud section.
  const flat = x => { const w = 25, out = new Float32Array(x.length).fill(NaN); for (let i = 0; i < x.length; i++) { if (!finite(x[i])) continue; let s = 0, c = 0; for (let j = Math.max(0, i - w); j <= Math.min(x.length - 1, i + w); j++) if (finite(x[j])) { s += x[j]; c++; } out[i] = x[i] - s / c; } return out; };
  const m = flat(series(v, from, n)), a = flat(series(level, from - max, n + 2 * k)), r = [];
  for (let d = -k; d <= k; d++) { let xy = 0, xx = 0, yy = 0, c = 0; for (let i = 0; i < n; i++) { const p = m[i], q = a[i + k + d]; if (!finite(p) || !finite(q)) continue; xy += p * q; xx += p * p; yy += q * q; c++; } r.push(c > n / 2 && xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0); }
  let b = 0; r.forEach((x, i) => { if (x > r[b]) b = i; });
  if (b === 0 || b === 2 * k || r[b] < 0.35) return null;
  const rival = Math.max(...r.filter((_, i) => Math.abs(i - b) * step > 0.12)), den = r[b - 1] - 2 * r[b] + r[b + 1], off = den < 0 ? 0.5 * (r[b - 1] - r[b + 1]) / den : 0;
  if (r[b] - rival < 0.08) return null; // regular pulses match at several delays
  return { seconds: (b - k + off) * step, strength: r[b], span: to - from };
}

/** Smooths the choice of clock for camera frames: capture time when the browser gives one, else the time it was shown. */
export function frameTime(meta, now) {
  for (const key of ['captureTime', 'presentationTime']) { const v = meta?.[key]; if (finite(v) && v <= now + 5 && now - v < 1000) return { at: v, source: key }; }
  return { at: now, source: 'callback' };
}

/** Withholds a single sample that jumps away from its neighbours; accepts it if the next one agrees. */
export class JumpGuard {
  constructor(limits = { headYaw: 25, headPitch: 25, headTilt: 25, irisOffset: 0.3, irisVertical: 0.25 }) { this.limits = limits; this.past = {}; }
  /** Returns the keys to withhold. */
  check(values, t) {
    const bad = [];
    for (const [k, limit] of Object.entries(this.limits)) {
      const v = values[k]; if (!finite(v)) continue;
      const h = this.past[k] ||= { good: [], held: null }; h.good = h.good.filter(p => t - p.t < 0.5);
      const c = median(h.good.map(p => p.v));
      if (h.good.length >= 3 && Math.abs(v - c) > limit) {
        if (!(h.held && t - h.held.t < 0.3 && Math.abs(v - h.held.v) < limit)) { h.held = { t, v }; bad.push(k); continue; }
        h.good = []; // the next sample agrees, so the jump was real: start again from here
      }
      h.held = null; h.good.push({ t, v }); if (h.good.length > 5) h.good.shift();
    }
    return bad;
  }
}
