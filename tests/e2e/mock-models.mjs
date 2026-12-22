// Stand-ins for the MediaPipe bundles. Output is SYNTHETIC: this checks app plumbing, never model accuracy.
import { face, body, shapes, matrix, rng } from '/tests/engine/synthetic.mjs';
const cfg = window.__mock || {}, r = rng(4), t0 = () => (performance.now() - (window.__t0 ??= performance.now())) / 1000;
const spin = ms => { const e = performance.now() + (ms || 0); while (performance.now() < e); };
let calls = 0, poseCalls = 0;
export const FilesetResolver = { forAudioTasks: async () => ({}), forVisionTasks: async () => ({}) };
export class AudioClassifier {
  static async createFromOptions() { window.__created = (window.__created || 0) + 1; return new this(); }
  classify(x) {
    if (x.length !== 15600) throw Error('expected 15600 samples, got ' + x.length);
    const t = t0(), laugh = t > 16 && t < 24 ? 0.6 : 0.01, cat = o => Object.entries(o).map(([categoryName, score]) => ({ categoryName, score }));
    return [{ classifications: [{ categories: cat({ Speech: t > 5 && t < 15 ? 0.8 : 0.02, Laughter: laugh, Giggle: laugh / 2, Silence: 0.1 }) }] }];
  }
  close() {}
}
export class FaceLandmarker {
  static FACE_LANDMARKS_TESSELATION = Array.from({ length: 470 }, (_, i) => ({ start: i, end: i + 7 }));
  static async createFromOptions() { if (cfg.faceFails) throw Error('mock face load failure'); return new this(); }
  async setOptions(o) { (window.__opts ||= {}).face = o.numFaces; }
  detectForVideo(video) {
    spin(cfg.faceMs); calls++;
    if (cfg.throwOnce && calls === 10) throw Error('mock transient error');
    const t = t0(), laughing = t > 16 && t < 24, yaw = 8 * Math.sin(Math.max(0, t - 5)), n = () => (r() - 0.5) * 0.6;
    if (cfg.lostFrom && t > cfg.lostFrom) return { faceLandmarks: [] };
    if (cfg.group) { // [{x, laughs, from, until}], returned in shuffled order as a real model may
      const w = video.videoWidth, h = video.videoHeight, on = cfg.group.filter(p => t >= (p.from || 0) && t < (p.until || 1e9)).sort(() => r() - 0.5);
      return {
        faceLandmarks: on.map(p => face({ yaw: p.yaw || 0, mouth: laughing && p.laughs ? 2.2 : 0.5, noise: n, scale: 7 * w / 640, w, h, cx: p.x, cy: 0.35 })),
        faceBlendshapes: on.map(p => ({ categories: shapes(laughing && p.laughs ? { mouthSmileLeft: 0.8, mouthSmileRight: 0.8 } : {}) })), facialTransformationMatrixes: on.map(p => matrix(p.yaw || 0, 0, 0)),
      };
    }
    const f = face({ yaw, mouth: laughing ? 2.2 : 0.5, noise: n, scale: 13, cy: 0.4 }), many = (cfg.secondPersonAt && t > cfg.secondPersonAt) || (cfg.ghost && calls === 12);
    return { faceLandmarks: many ? [f, f] : [f], faceBlendshapes: [{ categories: shapes(laughing ? { mouthSmileLeft: 0.8, mouthSmileRight: 0.8, jawOpen: 0.5 } : {}) }], facialTransformationMatrixes: [matrix(yaw, 0, 0)] };
  }
  close() {}
}
export class PoseLandmarker {
  static POSE_CONNECTIONS = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24]].map(([start, end]) => ({ start, end }));
  static async createFromOptions() { return new this(); }
  async setOptions(o) { (window.__opts ||= {}).pose = o.numPoses; }
  detectForVideo() { spin(cfg.poseMs); poseCalls++;
    if (cfg.group) { const t = t0(), all = cfg.group.filter(p => t >= (p.from || 0) && t < (p.until || 1e9)).map(p => { const b = body(); for (const q of b.lm) { q.x += p.x - 0.5; q.y += 0.1; } return b; }); return { landmarks: all.map(b => b.lm), worldLandmarks: all.map(b => b.world) }; }
 const b = body(); for (const p of b.lm) p.y += 0.15; b.lm[29].visibility = b.lm[30].visibility = 0.2; return { landmarks: [b.lm], worldLandmarks: [b.world] }; }
  close() {}
}
