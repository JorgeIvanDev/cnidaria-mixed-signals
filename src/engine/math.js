// Shared numeric helpers. No DOM, no globals: everything here runs in Node.
export const finite = Number.isFinite;
export const deg = r => r * 180 / Math.PI;
export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
/** Linear 0..1 ramp between lo and hi. Used to turn a signal property into a confidence factor. */
export const ramp = (x, lo, hi) => finite(x) ? clamp((x - lo) / (hi - lo), 0, 1) : 0;

export const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: (a.z || 0) - (b.z || 0) });
export const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
export const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
export const norm = a => Math.sqrt(dot(a, a));
export const unit = a => { const n = norm(a); return n > 1e-9 ? { x: a.x / n, y: a.y / n, z: a.z / n } : null; };
export const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: ((a.z || 0) + (b.z || 0)) / 2 });

export function median(values) {
  const b = values.filter(finite).sort((x, y) => x - y), i = b.length >> 1;
  return !b.length ? null : b.length % 2 ? b[i] : (b[i - 1] + b[i]) / 2;
}
export function mad(values, centre = median(values)) {
  return centre === null ? null : median(values.filter(finite).map(x => Math.abs(x - centre)));
}
export function quantile(values, q) {
  const b = values.filter(finite).sort((x, y) => x - y);
  if (!b.length) return null;
  const p = clamp(q, 0, 1) * (b.length - 1), i = Math.floor(p);
  return b[i] + (b[Math.min(i + 1, b.length - 1)] - b[i]) * (p - i);
}
/** Wrap an angle in degrees to [-180, 180). */
export const wrap180 = a => ((a + 180) % 360 + 360) % 360 - 180;
/** Median of directions. An ordinary median of 179 and -179 is 0, which is the opposite direction. */
export function circularMedian(values) {
  const v = values.filter(finite);
  if (!v.length) return null;
  let s = 0, c = 0;
  for (const a of v) { s += Math.sin(a * Math.PI / 180); c += Math.cos(a * Math.PI / 180); }
  if (Math.hypot(s, c) / v.length < 0.2) return null; // no dominant direction to report
  const centre = deg(Math.atan2(s, c));
  return wrap180(centre + median(v.map(a => wrap180(a - centre))));
}

/** One Euro filter (Casiez et al., CHI 2012): steady when still, responsive when moving. Display only. */
export class OneEuro {
  constructor({ minCutoff = 1.2, beta = 0.02, dCutoff = 1 } = {}) { Object.assign(this, { minCutoff, beta, dCutoff }); this.reset(); }
  reset() { this.t = null; this.x = null; this.dx = 0; }
  next(x, t) {
    if (!finite(x) || !finite(t)) return x;
    if (this.t === null || t - this.t > 0.5 || t <= this.t) { this.t = t; this.x = x; this.dx = 0; return x; }
    const dt = t - this.t, alpha = fc => 1 / (1 + 1 / (2 * Math.PI * fc * dt));
    this.dx += alpha(this.dCutoff) * ((x - this.x) / dt - this.dx);
    this.x += alpha(this.minCutoff + this.beta * Math.abs(this.dx)) * (x - this.x);
    this.t = t;
    return this.x;
  }
}
/** Smooths overlay landmarks. Measurements are always taken from the raw landmarks. */
export class LandmarkSmoother {
  constructor() { this.f = []; }
  reset() { this.f = []; }
  next(points, t) {
    if (this.f.length !== points.length) this.f = points.map(() => [new OneEuro({ minCutoff: 2, beta: 8 }), new OneEuro({ minCutoff: 2, beta: 8 })]);
    return points.map((p, i) => ({ ...p, x: this.f[i][0].next(p.x, t), y: this.f[i][1].next(p.y, t) }));
  }
}
