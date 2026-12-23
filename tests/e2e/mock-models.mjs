// Stand-ins for the MediaPipe bundles. They look at the PIXELS: a head is found by its hair colour, and only if it is
// large enough in the picture it was given and mostly uncovered, as with the real detector (tests/e2e/lab.py). Checks
// plumbing, not accuracy.
import { body, face, matrix, shapes } from 'BASE/tests/engine/synthetic.mjs';
const cfg = CONFIG, HAIR = [[110, 20, 20], [20, 95, 35], [25, 35, 130], [105, 20, 110], [110, 95, 15]], ROLL = [10, -10, 20, -20, 0], inPage = typeof window !== 'undefined';
const spin = ms => { const e = performance.now() + (ms || 0); while (performance.now() < e); }; let calls = 0, g, ghosted = false;
function heads(image, least) {
  spin(0); const w = image.videoWidth || image.width, h = image.videoHeight || image.height;
  if (!g || g.canvas.width !== w || g.canvas.height !== h) g = (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h })).getContext('2d', { willReadFrequently: true });
  g.drawImage(image, 0, 0); const d = g.getImageData(0, 0, w, h).data, step = w > 600 ? 2 : 1, out = [];
  const B = HAIR.map(() => ({ x0: 1e9, x1: -1, y0: 1e9, y1: -1, n: 0 }));
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) { const i = (y * w + x) * 4; for (let k = 0; k < 5; k++) if (Math.abs(d[i] - HAIR[k][0]) + Math.abs(d[i + 1] - HAIR[k][1]) + Math.abs(d[i + 2] - HAIR[k][2]) < 36) { const b = B[k]; b.x0 = Math.min(b.x0, x); b.x1 = Math.max(b.x1, x); b.y0 = Math.min(b.y0, y); b.y1 = Math.max(b.y1, y); b.n++; } }
  B.forEach((b, k) => { const u = (b.x1 - b.x0) / 113; if (b.n < 25 || u * 96 < least * w || b.x1 - b.x0 < 1.15 * (b.y1 - b.y0)) return; /* a whole head of hair is 1.3 to 1.7 times as wide as high; a strip beside someone else's head is narrower */ const r = ROLL[k] * Math.PI / 180, x = (b.x0 + b.x1) / 2 - 18 * u * Math.sin(r), y = b.y0 + 78 * u; let m = 0; for (let q = 10 * u; q < 60 * u; q++) { const i = (Math.round(y + q * Math.cos(r)) * w + Math.round(x - q * Math.sin(r))) * 4; if (d[i] < 95 && d[i] > 35 && d[i + 1] < 40 && d[i + 2] < 45) m++; } out.push({ k, x, y, u, open: m / (u * 34), w, h }); });
  return out.sort(() => Math.random() - 0.5);
}
export const FilesetResolver = { forAudioTasks: async () => ({}), forVisionTasks: async () => { await new Promise(r => setTimeout(r, cfg.loadMs || 0)); return {}; } };
export class AudioClassifier {
  static async createFromOptions() { window.__created = (window.__created || 0) + 1; return new this(); }
  classify(x) {
    if (x.length !== 15600) throw Error('expected 15600 samples, got ' + x.length);
    const t = window.__t0 ? (performance.now() - window.__t0) / 1000 : 0, laugh = t > 17 && t < 24 ? 0.06 : 0.001, cat = o => Object.entries(o).map(([categoryName, score]) => ({ categoryName, score }));
    return [{ classifications: [{ categories: cat({ Speech: t > 6 && t < 15 ? 0.8 : 0.02, Laughter: t > 25.5 && t < 27 ? 0.05 : laugh, Cough: t > 25.5 && t < 27 ? 0.6 : 0, Silence: 0.1 }) }] }];
  }
  close() {}
}
export class FaceLandmarker {
  static FACE_LANDMARKS_TESSELATION = Array.from({ length: 470 }, (_, i) => ({ start: i, end: i + 7 }));
  static async createFromOptions(_, o) { if (cfg.noWorker && !inPage) throw Error('mock: no WebGL in worker'); if (cfg.faceFails) throw Error('mock face load failure'); const f = new this(); f.max = o.numFaces; return f; }
  async setOptions(o) { this.max = o.numFaces; }
  detect(image) {
    spin(cfg.faceMs); calls++; if (cfg.throwOnce && calls === 10) throw Error('mock transient error');
    const f = heads(image, 0.11).slice(0, this.max), n = () => (Math.random() - 0.5) * 0.02;
    if (cfg.ghost && calls >= 14 && !ghosted && f.length && (ghosted = true)) f.push({ ...f[0], x: f[0].x + 165 * f[0].u });
    return { faceLandmarks: f.map(q => face({ roll: ROLL[q.k], mouth: 0.2 + 3 * q.open, scale: 7.3 * q.u, w: q.w, h: q.h, cx: q.x / q.w, cy: q.y / q.h, noise: () => n() * q.u })), faceBlendshapes: f.map(q => ({ categories: shapes(q.open > 0.5 ? { mouthSmileLeft: 0.8, mouthSmileRight: 0.8, jawOpen: 0.5 } : {}) })), facialTransformationMatrixes: f.map(q => matrix(0, 0, ROLL[q.k])) };
  }
  close() {}
}
export class PoseLandmarker {
  static async createFromOptions(_, o) { if (cfg.noWorker && !inPage) throw Error('mock: no WebGL in worker'); const p = new this(); p.max = o.numPoses; return p; }
  async setOptions(o) { this.max = o.numPoses; }
  detectForVideo(image) {
    spin(cfg.poseMs); const all = heads(image, 0.02).filter(q => q.u * 960 > 300).slice(0, this.max).map(q => { const b = body(), s = q.u * 100 / 0.78, at = (i, a, c) => { b.lm[i] = { ...b.lm[i], x: (q.x + a * s) / q.w, y: (q.y + c * s) / q.h }; }; at(0, 0, 0); at(7, 0.38, 0); at(8, -0.38, 0); at(11, 0.85, 1.15); at(12, -0.85, 1.15); at(13, 1.1, 2.3); at(14, -1.1, 2.3); at(15, 1, 3.3); at(16, -1, 3.3); at(23, 0.35, 3.5); at(24, -0.35, 3.5); at(29, 0.42, 6.7); at(30, -0.42, 6.7); at(31, 0.65, 6.85); at(32, -0.65, 6.85); return b; });
    return { landmarks: all.map(b => b.lm), worldLandmarks: all.map(b => b.world) };
  }
  close() {}
}
