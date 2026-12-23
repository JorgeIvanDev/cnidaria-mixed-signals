// Synthetic ground truth. These are geometric models, NOT real faces: they prove the maths, not model accuracy.
const D = Math.PI / 180;
export function rotation(yaw, pitch, roll) { // Ry * Rx * Rz in a y-up, z-to-camera frame, engine sign conventions
  const [a, b, c] = [yaw * D, -pitch * D, -roll * D], [cy, sy, cx, sx, cz, sz] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b), Math.cos(c), Math.sin(c)];
  return [[cy * cz + sy * sx * sz, -cy * sz + sy * sx * cz, sy * cx], [cx * sz, cx * cz, -sx], [-sy * cz + cy * sx * sz, sy * sz + cy * sx * cz, cy * cx]];
}
const mul = (R, v) => R.map(r => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
export function matrix(yaw, pitch, roll, scale = 1) {
  const R = rotation(yaw, pitch, roll), data = new Float32Array(16);
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) data[c * 4 + r] = R[r][c] * scale;
  data[14] = -40; data[15] = 1;
  return { rows: 4, columns: 4, data };
}
/** Key points in face units: x to subject's left, y up, z to camera. Orthographic projection. */
export function face({ yaw = 0, pitch = 0, roll = 0, gazeX = 0, gazeY = 0, mouth = 0.6, lid = 0.9, w = 640, h = 480, scale = 14, cx = 0.5, cy = 0.5, noise = () => 0 } = {}) {
  const pts = Array.from({ length: 478 }, (_, i) => { const t = i / 478 * 2 * Math.PI * 7, r = Math.sqrt(i / 478); return [6.5 * r * Math.cos(t), 8 * r * Math.sin(t), 3 * (1 - r)]; });
  Object.assign(pts, { 234: [-6.8, 0.5, -1], 454: [6.8, 0.5, -1], 10: [0, 8.8, 4.3], 152: [0, -8.8, 4.3], 33: [-4.4, 2.6, 3.2], 133: [-1.8, 2.6, 3.2], 362: [1.8, 2.6, 3.2], 263: [4.4, 2.6, 3.2],
    159: [-3.1, 2.6 + lid / 2, 3.9], 145: [-3.1, 2.6 - lid / 2, 3.9], 386: [3.1, 2.6 + lid / 2, 3.9], 374: [3.1, 2.6 - lid / 2, 3.9],
    468: [-3.1 + gazeX * 2.6, 2.6 + gazeY * 2.6, 4.1], 473: [3.1 + gazeX * 2.6, 2.6 + gazeY * 2.6, 4.1], // iris bulges 0.9 in front of the corners
    13: [0, -3.5 + mouth / 2, 5], 14: [0, -3.5 - mouth / 2, 5], 61: [-2.5, -3.5, 4], 291: [2.5, -3.5, 4] });
  const R = rotation(yaw, pitch, roll);
  return pts.map(p => { const [x, y, z] = mul(R, p); return { x: cx + (x * scale + noise()) / w, y: cy + (-y * scale + noise()) / h, z: -z * scale / w }; });
}
export const shapes = (o = {}) => Object.entries({ mouthSmileLeft: 0.1, mouthSmileRight: 0.1, eyeBlinkLeft: 0.05, eyeBlinkRight: 0.05, jawOpen: 0.05, ...o }).map(([categoryName, score]) => ({ categoryName, score }));
export function body({ yaw = 0, visibility = 0.98 } = {}) {
  const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility })), c = Math.cos(yaw * D), s = Math.sin(yaw * D);
  const put = (i, x, y, z = 0) => { lm[i] = { x: 0.5 + (x * c - -z * s) * 0.4 / 1, y: 0.45 + y * 0.5, z: 0, visibility }; world[i] = { x: x * c + -z * s, y, z: x * s + z * c, visibility }; };
  const world = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility }));
  put(0, 0, -0.35, -0.1); put(11, 0.18, -0.1); put(12, -0.18, -0.1); put(13, 0.22, 0.15); put(14, -0.22, 0.15); put(15, 0.22, 0.4); put(16, -0.4, 0.15);
  put(23, 0.12, 0.4); put(24, -0.12, 0.4); put(29, 0.12, 0.9); put(30, -0.12, 0.9); put(31, 0.2, 0.93); put(32, -0.2, 0.93);
  return { lm, world };
}
export function rng(seed = 1) { return () => (seed = (seed * 16807) % 2147483647) / 2147483647; }
export const tone = (f, sr, n, a = 0.3) => Float32Array.from({ length: n }, (_, i) => a * Math.sin(2 * Math.PI * f * i / sr));
export const voice = (f, sr, n) => Float32Array.from({ length: n }, (_, i) => { let s = 0; for (let h = 1; h <= 6; h++) if (f * h < sr / 2) s += Math.sin(2 * Math.PI * f * h * i / sr) / h; return 0.15 * s; });
export const rms = a => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);
