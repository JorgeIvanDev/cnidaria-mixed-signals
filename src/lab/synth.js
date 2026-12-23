// Synthetic stimuli for engine checks: drawn faces and generated sound. No real person is represented.
// Useful for finding failures and comparing settings; NOT evidence of accuracy on people.
export function rng(seed = 1) { return () => (seed = (seed * 16807) % 2147483647) / 2147483647; }

/** Shaded cartoon face. `size` = face width in px. `gaze` -1..1 moves the irises toward image right / down. */
export function drawFace(c, { x, y, size, roll = 0, gazeX = 0, gazeY = 0, mouth = 0.1, lid = 1, skin = '#d9a27e', hair = '#2d1d14' }) {
  const u = size / 100, el = (cx, cy, rx, ry, fill, rot = 0) => { c.beginPath(); c.ellipse(cx, cy, rx, ry, rot, 0, 7); c.fillStyle = fill; c.fill(); };
  c.save(); c.translate(x, y); c.rotate(roll * Math.PI / 180); c.scale(u, u); c.lineCap = 'round';
  c.fillStyle = '#b07d5c'; c.fillRect(-20, 45, 40, 45); // neck
  el(0, -18, 56, 60, hair);
  const g = c.createRadialGradient(-10, -10, 10, 0, 0, 78); g.addColorStop(0, '#efc2a0'); g.addColorStop(0.6, skin); g.addColorStop(1, '#96643f');
  el(-50, 2, 7, 13, skin); el(50, 2, 7, 13, skin); el(0, 0, 48, 64, g);
  c.beginPath(); c.moveTo(-50, -14); c.bezierCurveTo(-46, -76, 46, -76, 50, -14); c.bezierCurveTo(34, -46, -20, -48, -50, -14); c.fillStyle = hair; c.fill();
  for (const s of [-1, 1]) {
    el(s * 20, -10, 14, 9, 'rgba(110,60,35,.28)');
    c.save(); c.beginPath(); c.moveTo(s * 20 - 11, -8); c.quadraticCurveTo(s * 20, -8 - 11 * lid, s * 20 + 11, -8); c.quadraticCurveTo(s * 20, -8 + 8 * lid, s * 20 - 11, -8); c.fillStyle = '#f7f3ee'; c.fill(); c.clip();
    el(s * 20 + gazeX * 5.5, -9 + gazeY * 2.5, 5, 5, '#4d3018'); el(s * 20 + gazeX * 5.5, -9 + gazeY * 2.5, 2.3, 2.3, '#0b0706'); el(s * 20 + gazeX * 5.5 - 1.4, -10.6 + gazeY * 2.5, 0.9, 0.9, '#fff'); c.restore();
    c.strokeStyle = '#35201a'; c.lineWidth = 1.5; c.beginPath(); c.moveTo(s * 20 - 11, -8); c.quadraticCurveTo(s * 20, -8 - 11 * lid, s * 20 + 11, -8); c.stroke();
    c.strokeStyle = hair; c.lineWidth = 3.4; c.beginPath(); c.moveTo(s * 9, -22); c.quadraticCurveTo(s * 21, -29, s * 33, -21); c.stroke();
    el(s * 27, 14, 11, 8, 'rgba(205,95,80,.18)');
  }
  const n = c.createLinearGradient(-9, 0, 9, 0); n.addColorStop(0, 'rgba(255,225,200,.65)'); n.addColorStop(1, 'rgba(120,65,40,.45)');
  c.beginPath(); c.moveTo(-4, -8); c.quadraticCurveTo(-7, 10, -9, 15); c.quadraticCurveTo(0, 22, 9, 15); c.quadraticCurveTo(7, 10, 4, -8); c.fillStyle = n; c.fill();
  el(-4.4, 17, 2.3, 1.4, '#5d3021'); el(4.4, 17, 2.3, 1.4, '#5d3021');
  const m = 1 + mouth * 16; el(0, 34, 16, 3.5 + m, '#a94a48'); el(0, 34, 12.5, m, '#3a0f12'); if (mouth > 0.2) el(0, 34 - m + 2, 10, 2, '#f4efe8');
  el(0, 50, 12, 3, 'rgba(110,60,35,.22)'); c.restore();
}
/** Simple standing figure with the face on top. `h` = body height in px, `x`,`y` = face centre. */
export function drawPerson(c, { x, y, h, shirt = '#3f6d9c', ...face }) {
  const s = h / 7.5, limb = (pts, w, col) => { c.strokeStyle = col; c.lineWidth = w; c.lineCap = c.lineJoin = 'round'; c.beginPath(); pts.forEach(([a, b], i) => c[i ? 'lineTo' : 'moveTo'](x + a * s, y + b * s)); c.stroke(); };
  limb([[-0.35, 3.4], [-0.4, 5], [-0.42, 6.7]], s * 0.5, '#2b3345'); limb([[0.35, 3.4], [0.4, 5], [0.42, 6.7]], s * 0.5, '#2b3345'); limb([[-0.42, 6.75], [-0.65, 6.85]], s * 0.28, '#1b1b1b'); limb([[0.42, 6.75], [0.65, 6.85]], s * 0.28, '#1b1b1b');
  limb([[-0.85, 1.15], [-1.1, 2.3], [-1.0, 3.3]], s * 0.34, '#d9a27e'); limb([[0.85, 1.15], [1.1, 2.3], [1.0, 3.3]], s * 0.34, '#d9a27e');
  c.fillStyle = shirt; c.beginPath(); c.moveTo(x - 1.05 * s, y + 1.05 * s); c.quadraticCurveTo(x, y + 0.7 * s, x + 1.05 * s, y + 1.05 * s); c.lineTo(x + 0.7 * s, y + 3.6 * s); c.lineTo(x - 0.7 * s, y + 3.6 * s); c.fill();
  drawFace(c, { x, y, size: s * 0.78, ...face });
}
export function scene(c, w, h) { const g = c.createLinearGradient(0, 0, 0, h); g.addColorStop(0, '#c9cfd2'); g.addColorStop(1, '#8f8a83'); c.fillStyle = g; c.fillRect(0, 0, w, h); }

/** Source-filter voice. Each segment: {t, dur, f0, f1, amp, noise, formants:[Hz...]} */
export function voiceTrack(segments, seconds, sr = 16000, seed = 1) {
  const n = Math.round(seconds * sr), out = new Float32Array(n), r = rng(seed);
  for (const s of segments) {
    const a = Math.floor(s.t * sr), len = Math.floor(s.dur * sr), f = s.formants || [600, 1700, 2600], y = new Float32Array(len); let phase = 0, prev = 0;
    for (let i = 0; i < len; i++) {
      const u = i / len, f0 = s.f0 + ((s.f1 ?? s.f0) - s.f0) * u; phase += f0 * (1 + 0.01 * (r() - 0.5)) / sr; phase -= Math.floor(phase);
      const glottal = phase < 0.6 ? Math.sin(Math.PI * phase / 0.6) ** 2 : 0, src = (glottal - prev) * (1 - (s.noise || 0)) * 4 + (r() - 0.5) * (0.06 + 1.4 * (s.noise || 0)); prev = glottal; y[i] = src;
    }
    const sum = new Float32Array(len);
    f.forEach((fc, k) => { const bw = 70 + 40 * k, q = Math.exp(-Math.PI * bw / sr), b1 = 2 * q * Math.cos(2 * Math.PI * fc / sr), b2 = -q * q; let y1 = 0, y2 = 0; for (let i = 0; i < len; i++) { const v = y[i] + b1 * y1 + b2 * y2; y2 = y1; y1 = v; sum[i] += v * (1 - q) / (k + 1); } });
    for (let i = 0; i < len && a + i < n; i++) if (a + i >= 0) { const u = i / len; out[a + i] += (s.amp ?? 1) * sum[i] * Math.min(1, u / 0.15) * Math.min(1, (1 - u) / 0.3); }
  }
  let peak = 1e-9; for (const v of out) peak = Math.max(peak, Math.abs(v)); for (let i = 0; i < n; i++) out[i] = out[i] / peak * 0.5;
  return out;
}
/** "ha-ha-ha": short, regular, breathy voiced bursts with falling pitch. */
export function giggle(seconds = 1, { rate = 5, f0 = 330, seed = 1, sr = 16000 } = {}) {
  const r = rng(seed), seg = []; let t = 0.05 + 0.05 * r(), k = 0;
  while (t < seconds - 0.1) { const p = 1 / rate * (1 + 0.08 * (r() - 0.5)), a = Math.pow(0.93, k); seg.push({ t, dur: p * 0.4, f0, noise: 0.95, amp: 0.25 * a, formants: [900, 1800, 2900] }); seg.push({ t: t + p * 0.38, dur: p * 0.5, f0: f0 * (1.1 - 0.025 * k), f1: f0 * (0.95 - 0.025 * k), noise: 0.15, amp: a, formants: [750, 1500, 2700] }); t += p; k++; }
  return voiceTrack(seg, seconds, sr, seed);
}
/** Speech-like babble: irregular syllables, changing vowels, joined voicing, fricatives and pauses. */
export function babble(seconds = 1, { f0 = 140, seed = 1, sr = 16000 } = {}) {
  const r = rng(seed), vowels = [[300, 2300, 3000], [700, 1200, 2600], [500, 1800, 2500], [350, 800, 2300], [600, 1000, 2500]], seg = []; let t = 0.02;
  while (t < seconds) { const d = 0.09 + 0.22 * r() ** 1.5, a = f0 * (0.85 + 0.4 * r()); if (r() < 0.35) { seg.push({ t, dur: 0.07, f0: a, noise: 1, amp: 0.3, formants: [3500, 5000, 6500] }); t += 0.05; } seg.push({ t, dur: d + 0.03, f0: a, f1: a * (0.85 + 0.3 * r()), noise: 0.04, amp: 0.5 + 0.5 * r(), formants: vowels[Math.floor(r() * 5)] }); t += d; if (r() < 0.15) t += 0.12 + 0.2 * r(); }
  return voiceTrack(seg, seconds, sr, seed);
}
