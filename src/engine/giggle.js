// Acoustic description of a short window: syllable-like bursts, their timing, pitch and breathiness.
// These describe sound. They do not say what anyone felt.
import { median, quantile } from './math.js';
import { PitchTracker } from './audio.js';

const RATE = 16000, HOP = 160; // 10 ms
const pitch = new PitchTracker(RATE, { gate: 0, clarity: 0.75 });
const TARGET = 0.08, MAX_GAIN = 100;

/** Brings a quiet window to a standard level. YAMNet's scores fall towards zero as the same sound gets quieter. */
export function normalise(x) {
  let ss = 0, peak = 0; for (const v of x) { ss += v * v; peak = Math.max(peak, Math.abs(v)); }
  const rms = Math.sqrt(ss / x.length); if (!(rms > 1e-6)) return { samples: x, gain: 1, rms };
  const gain = Math.min(TARGET / rms, 0.98 / peak, MAX_GAIN);
  return { samples: x.map(v => v * gain), gain, rms };
}

export function describe(x) {
  const n = Math.floor(x.length / HOP), env = new Float32Array(n), diff = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0, d = 0; for (let j = i * HOP; j < (i + 1) * HOP; j++) { s += x[j] * x[j]; const e = x[j] - (j ? x[j - 1] : 0); d += e * e; } env[i] = Math.sqrt(s / HOP); diff[i] = Math.sqrt(d / HOP); }
  const smooth = env.map((v, i) => (env[Math.max(0, i - 1)] + 2 * v + env[Math.min(n - 1, i + 1)]) / 4), top = quantile([...smooth], 0.95), low = quantile([...smooth], 0.1);
  if (!(top > 1e-6)) return null;
  // Peaks at least 90 ms apart that rise clearly above the dips on both sides.
  const peaks = [];
  for (let i = 1; i < n - 1; i++) {
    if (smooth[i] < 0.25 * top || smooth[i] < smooth[i - 1] || smooth[i] <= smooth[i + 1]) continue;
    const prev = peaks[peaks.length - 1]; let dip = smooth[i];
    for (let j = i; j > (prev ?? -1); j--) dip = Math.min(dip, smooth[j]);
    if (prev === undefined) peaks.push(i);
    else if (i - prev >= 9 && dip < 0.65 * Math.min(smooth[i], smooth[prev])) peaks.push(i);
    else if (smooth[i] > smooth[prev]) peaks[peaks.length - 1] = i;
  }
  const gaps = peaks.slice(1).map((p, i) => (p - peaks[i]) / 100), gap = median(gaps);
  const f0 = []; let frames = 0;
  for (let a = 0; a + 1024 <= x.length; a += 512) { if (env[Math.min(n - 1, Math.floor((a + 512) / HOP))] < 0.2 * top) continue; frames++; const p = pitch.estimate(x.subarray(a, a + 1024)).pitch; if (p) f0.push(p); }
  let e = 0, de = 0; for (let i = 0; i < n; i++) { e += env[i] ** 2; de += diff[i] ** 2; }
  return {
    bursts: peaks.length, rate: gap ? 1 / gap : null, irregular: gaps.length > 1 ? median(gaps.map(g => Math.abs(g - gap))) / gap : null,
    depth: 1 - low / top, voiced: frames ? f0.length / frames : 0, f0: median(f0), bright: Math.sqrt(de / Math.max(e, 1e-12)),
    active: smooth.filter(v => v > 0.3 * top).length / n,
  };
}
