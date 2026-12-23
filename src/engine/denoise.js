// Steady-noise reduction for the classifier's input. The noise profile comes from the quiet opening of the scan.
const N = 512, H = 256, B = N / 2 + 1;
const win = Float32Array.from({ length: N }, (_, i) => Math.sin(Math.PI * (i + 0.5) / N)); // sine window: perfect reconstruction at 50%
const cos = Float32Array.from({ length: N / 2 }, (_, i) => Math.cos(2 * Math.PI * i / N)), sin = Float32Array.from({ length: N / 2 }, (_, i) => Math.sin(2 * Math.PI * i / N));
const rev = Uint16Array.from({ length: N }, (_, i) => { let r = 0; for (let b = 1, v = i; b < N; b <<= 1, v >>= 1) r = r << 1 | v & 1; return r; });
function fft(re, im, inverse) {
  for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= N; len <<= 1) for (let i = 0, half = len >> 1, step = N / len; i < N; i += len) for (let k = 0; k < half; k++) {
    const c = cos[k * step], s = inverse ? sin[k * step] : -sin[k * step], a = i + k, b = a + half, x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
    re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
  }
}
function frames(x, each) {
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let a = -H; a < x.length; a += H) { for (let i = 0; i < N; i++) { re[i] = (x[a + i] || 0) * win[i]; im[i] = 0; } fft(re, im, false); each(re, im, a); }
}
/** Median power per band over quiet audio, so a click or a word in the quiet phase does not spoil it. */
export function noiseProfile(clips) {
  const rows = []; for (const x of clips) frames(x, (re, im, a) => { if (a < 0 || a + N > x.length) return; const p = new Float32Array(B); for (let i = 0; i < B; i++) p[i] = re[i] ** 2 + im[i] ** 2; rows.push(p); });
  if (rows.length < 8) return null;
  // Median of exponentially distributed power is ln 2 times its mean.
  return Float32Array.from({ length: B }, (_, b) => { const v = rows.map(r => r[b]).sort((p, q) => p - q); return v[v.length >> 1] / Math.LN2; });
}
/** Wiener-style suppression, smoothed over time and frequency to avoid musical noise. */
export function denoise(x, noise, { over = 2, floor = 0.08 } = {}) {
  if (!noise) return x;
  const out = new Float32Array(x.length), power = new Float32Array(B), g = new Float32Array(B); let first = true;
  frames(x, (re, im, a) => {
    for (let b = 0; b < B; b++) { const p = re[b] ** 2 + im[b] ** 2; power[b] = first ? p : 0.4 * power[b] + 0.6 * p; } first = false;
    for (let b = 0; b < B; b++) { const p = (power[Math.max(0, b - 1)] + 2 * power[b] + power[Math.min(B - 1, b + 1)]) / 4; g[b] = Math.max(floor, 1 - over * noise[b] / Math.max(p, 1e-12)); }
    for (let i = 0; i < N; i++) { const b = i < B ? i : N - i; re[i] *= g[b]; im[i] *= g[b]; }
    fft(re, im, true);
    for (let i = 0; i < N; i++) if (a + i >= 0 && a + i < out.length) out[a + i] += re[i] / N * win[i];
  });
  return out;
}
