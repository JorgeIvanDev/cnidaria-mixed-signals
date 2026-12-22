// Audio measurement: level, pitch, streaming resampling, windowing, sample clock.
import { finite } from './math.js';

export const YAMNET_RATE = 16000;
/** YAMNet's receptive field is 0.975 s. V0.5 sent 1.000 s, leaving a 25 ms remainder. */
export const YAMNET_SAMPLES = 15600;

/** Level of a block. An all-zero block means no signal reached us, which is not the same as a quiet room. */
export function level(a) {
  if (!a?.length) return { db: null, reason: 'no audio' };
  let ss = 0, m = 0, clipped = 0, live = false;
  for (const x of a) { ss += x * x; m += x; if (x !== 0) live = true; if (Math.abs(x) >= 0.999) clipped++; }
  if (!live) return { db: null, reason: 'microphone delivering no signal' };
  m /= a.length;
  const rms = Math.sqrt(Math.max(0, ss / a.length - m * m)); // DC offset is not sound
  return { db: Math.max(-100, 20 * Math.log10(Math.max(1e-5, rms))), rms, clipped: clipped / a.length };
}

/** Windowed-sinc low-pass kernel evaluated at offset x (input samples). */
function kernel(x, fc, half) {
  if (Math.abs(x) >= half) return 0;
  const s = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x), u = (x / half + 1) / 2;
  return s * (0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u)); // Blackman
}
const gcd = (a, b) => b ? gcd(b, a % b) : a;

/** Streaming polyphase resampler. Chunk boundaries leave no seam: output is identical however input is split. */
export class Resampler {
  constructor(from, to = YAMNET_RATE) {
    this.from = Math.round(from); this.to = to;
    const g = gcd(this.from, to); this.up = to / g; this.down = this.from / g;
    const low = Math.min(this.from, to);
    this.half = this.from === to ? 1 : Math.ceil(24 * this.from / low);
    const fc = 0.5 * low * 0.9 / this.from;
    this.taps = [];
    if (this.from !== to) for (let p = 0; p < this.up; p++) {
      const h = new Float32Array(2 * this.half + 1); let sum = 0;
      for (let k = 0; k < h.length; k++) sum += h[k] = kernel(k - this.half - p / this.up, fc, this.half);
      for (let k = 0; k < h.length; k++) h[k] /= sum; // exact unity gain at DC for every phase
      this.taps.push(h);
    }
    this.reset();
  }
  reset() { this.buf = new Float32Array(this.half); this.start = -this.half; this.n = 0; }
  /** Returns newly completed output samples; `outputStart` is the index of the first one. */
  push(chunk) {
    if (this.from === this.to) { const s = this.n; this.n += chunk.length; return { samples: Float32Array.from(chunk), outputStart: s }; }
    const b = new Float32Array(this.buf.length + chunk.length); b.set(this.buf); b.set(chunk, this.buf.length);
    const end = this.start + b.length, first = this.n, out = [];
    for (;;) {
      const num = this.n * this.down, i = Math.floor(num / this.up);
      if (i + this.half >= end) break;
      const h = this.taps[num % this.up], o = i - this.half - this.start; let s = 0;
      for (let k = 0; k < h.length; k++) s += h[k] * b[o + k];
      out.push(s); this.n++;
    }
    const keep = Math.max(0, Math.floor(this.n * this.down / this.up) - this.half - this.start);
    this.buf = b.slice(keep); this.start += keep;
    return { samples: Float32Array.from(out), outputStart: first };
  }
}

/** Overlapping fixed windows over a contiguous stream. Reset on a gap so no window splices across lost audio. */
export class Windower {
  constructor(size = YAMNET_SAMPLES, hop = size / 2) { this.size = size; this.hop = hop; this.reset(); }
  reset(at = 0) { this.buf = new Float32Array(this.size); this.fill = 0; this.at = at; }
  push(samples) {
    const out = [];
    for (let i = 0; i < samples.length;) {
      const n = Math.min(samples.length - i, this.size - this.fill);
      this.buf.set(samples.subarray(i, i + n), this.fill); this.fill += n; i += n;
      if (this.fill === this.size) {
        out.push({ samples: this.buf.slice(), start: this.at, end: this.at + this.size });
        this.buf.copyWithin(0, this.hop); this.fill -= this.hop; this.at += this.hop;
      }
    }
    return out;
  }
}

/** Full audio path: capture chunks in, model-ready windows with sample-accurate times out. */
export class AudioPipeline {
  constructor(rate) {
    this.rate = rate; this.resampler = new Resampler(rate); this.windower = new Windower();
    this.expected = null; this.origin = 0; this.gaps = 0; this.lost = 0; this.offset = Infinity;
  }
  /** `frame` = index of the chunk's first sample on the audio clock; `arrival` = seconds on the scan clock. */
  push(chunk, frame, arrival) {
    if (this.expected === null || Math.abs(frame - this.expected) > 1) {
      if (this.expected !== null) { this.gaps++; this.lost += Math.max(0, frame - this.expected); }
      this.resampler.reset(); this.windower.reset(); this.origin = frame;
    }
    this.expected = frame + chunk.length;
    // A callback can only be late, never early, so the smallest offset seen is the best clock estimate.
    this.offset = Math.min(this.offset, arrival - this.expected / this.rate);
    return this.windower.push(this.resampler.push(chunk).samples).map(w => ({
      samples: w.samples, start: this.time(w.start), end: this.time(w.end),
    }));
  }
  time(outputIndex) { return this.origin / this.rate + outputIndex / YAMNET_RATE + this.offset; }
}

/**
 * Pitch by the McLeod normalised square difference method, with parabolic refinement.
 * V0.5 searched only 70-400 Hz, so a 700 Hz laugh was reported as 350 Hz.
 */
export class PitchTracker {
  constructor(rate, { min = 65, max = 1100, clarity = 0.85, gate = 0.006 } = {}) {
    Object.assign(this, { rate, min, max, clarity, gate });
    this.target = Math.min(rate, 16000); this.rs = new Resampler(rate, this.target);
  }
  estimate(block) {
    const L = level(block);
    if (L.db === null) return { pitch: null, reason: L.reason };
    if (L.rms < this.gate) return { pitch: null, reason: 'too quiet for pitch' };
    this.rs.reset();
    let x = this.rs.push(block).samples; x = x.subarray(Math.min(64, x.length >> 3));
    const n = x.length, sr = this.target, top = Math.min(Math.ceil(sr / this.min) + 2, n >> 1);
    if (top < 8) return { pitch: null, reason: 'block too short' };
    let m = 0; for (const v of x) m += v; m /= n;
    const nsdf = new Float32Array(top + 1);
    let e = 0; for (const v of x) e += 2 * (v - m) ** 2;
    for (let k = 0; k <= top; k++) {
      let r = 0; for (let i = 0; i + k < n; i++) r += (x[i] - m) * (x[i + k] - m);
      nsdf[k] = e > 1e-12 ? 2 * r / e : 0;
      e -= (x[n - 1 - k] - m) ** 2 + (x[k] - m) ** 2;
    }
    // One candidate per positive lobe after the zero-lag lobe; take the first that is nearly the best.
    let k = 1; while (k < top && nsdf[k] > 0) k++;
    const peaks = [];
    while (k < top) {
      while (k < top && nsdf[k] <= 0) k++;
      let best = -1;
      while (k < top && nsdf[k] > 0) { if (nsdf[k] > nsdf[k - 1] && nsdf[k] >= nsdf[k + 1] && (best < 0 || nsdf[k] > nsdf[best])) best = k; k++; }
      if (best > 0) {
        const a = nsdf[best - 1], b = nsdf[best], c = nsdf[best + 1], d = a - 2 * b + c, s = d < 0 ? 0.5 * (a - c) / d : 0;
        peaks.push({ lag: best + s, v: b - 0.25 * (a - c) * s });
      }
    }
    if (!peaks.length) return { pitch: null, reason: 'no periodicity' };
    const max = Math.max(...peaks.map(p => p.v)), p = peaks.find(q => q.v >= 0.93 * max), f0 = sr / p.lag;
    if (p.v < this.clarity) return { pitch: null, reason: 'no clear pitch' };
    if (f0 < this.min || f0 > this.max) return { pitch: null, reason: 'outside voice range' };
    return { pitch: f0, clarity: Math.min(1, p.v) };
  }
}

/** Rate and regularity (0-1) of loudness pulses at 2.5-9 Hz. Speech pulses too: supporting evidence only. */
export function rhythm(samples, rate = YAMNET_RATE) {
  const hop = Math.round(rate / 100), n = Math.floor(samples.length / hop);
  if (n < 60) return null;
  const env = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = i * hop; j < (i + 1) * hop; j++) s += samples[j] ** 2; env[i] = Math.sqrt(s / hop); }
  const mean = env.reduce((a, b) => a + b, 0) / n; let v0 = 0;
  for (let i = 0; i < n; i++) { env[i] -= mean; v0 += env[i] ** 2; }
  if (mean < 1e-4 || Math.sqrt(v0 / n) < 0.15 * mean) return { rate: null, strength: 0 };
  const ac = []; for (let k = 0; k <= 41; k++) { let s = 0; for (let i = 0; i + k < n; i++) s += env[i] * env[i + k]; ac.push(s / v0 * n / (n - k)); }
  const peaks = []; for (let k = 11; k <= 40; k++) if (ac[k] > 0 && ac[k] > ac[k - 1] && ac[k] >= ac[k + 1]) peaks.push(k);
  // Multiples of the true period score about as well, so take the shortest near-best lag.
  const strongest = Math.max(0, ...peaks.map(k => ac[k])), best = peaks.find(k => ac[k] >= 0.85 * strongest);
  return best ? { rate: 100 / best, strength: Math.min(1, ac[best]) } : { rate: null, strength: 0 };
}

const LAUGH = /^(laughter|giggle|snicker|belly laugh|chuckle, chortle|chuckle|chortle)$/i;
/** Reads an AudioClassifier result. Missing laughter categories give null, not a score of 0. */
export function readScores(result) {
  // Only the first segment covers the window we sent. V0.5 pooled every segment, so a padded
  // remainder scoring "Silence" could replace the real top label.
  const cats = (result?.[0]?.classifications?.[0]?.categories || []).filter(c => finite(c.score));
  if (!cats.length) return null;
  const name = c => c.categoryName || c.displayName || '', find = n => cats.find(c => name(c) === n)?.score ?? null;
  const laughs = cats.filter(c => LAUGH.test(name(c))), top = cats.reduce((a, b) => a.score >= b.score ? a : b);
  return {
    score: laughs.length ? Math.max(...laughs.map(c => c.score)) : null, top: name(top), topScore: top.score,
    speech: find('Speech'), labels: laughs.map(c => ({ label: name(c), score: c.score })),
  };
}
