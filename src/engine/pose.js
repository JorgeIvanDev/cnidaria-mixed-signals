// Body geometry from MediaPipe Pose Landmarker (33 points). `world` is its metric 3D estimate.
import { ramp, deg, sub, dot, norm, mid } from './math.js';
import { Reading } from './measurement.js';

const VISIBLE = 0.65;
const axisTilt = (a, b) => ((deg(Math.atan2(b.y - a.y, b.x - a.x)) + 270) % 180) - 90;

export function measurePose(landmarks, width, height, world = null) {
  const out = new Reading();
  if (!landmarks?.length) return out.missAll('pose', 'no body');
  if (landmarks.length < 33 || !(width > 0) || !(height > 0)) return out.missAll('pose', 'incomplete landmarks');
  // The model extrapolates joints beyond the frame; those are guesses, so they do not count as seen.
  const conf = i => {
    const p = landmarks[i], v = p.visibility ?? 0;
    return v < VISIBLE || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1 ? 0 : ramp(v, 0.4, 0.9);
  };
  const all = (...ids) => Math.min(...ids.map(conf));
  const P = i => ({ x: landmarks[i].x * width, y: landmarks[i].y * height, z: 0 });
  const W = i => world?.length >= 33 ? world[i] : null;
  const hidden = 'joints not visible';

  const sq = all(11, 12), shoulder = Math.hypot(P(11).x - P(12).x, P(11).y - P(12).y);
  out.set('shoulderTilt', shoulder > 25 ? axisTilt(P(12), P(11)) : null, sq, hidden, 'shoulders too close together');
  const tq = all(11, 12, 23, 24), top = mid(P(11), P(12)), bot = mid(P(23), P(24));
  out.set('torsoTilt', norm(sub(top, bot)) > 25 ? deg(Math.atan2(top.x - bot.x, bot.y - top.y)) : null, tq, hidden);

  // Monocular depth is the weakest output of the pose model, so 3D estimates are capped at 0.7.
  const L = W(11), R = W(12);
  if (L && R) out.set('shoulderYaw', deg(Math.atan2(L.z - R.z, L.x - R.x)), sq * 0.7, hidden);
  else out.miss('shoulderYaw', 'no 3D estimate');
  for (const [key, s, e, w] of [['leftElbow', 11, 13, 15], ['rightElbow', 12, 14, 16]]) {
    if (!W(s)) { out.miss(key, 'no 3D estimate'); continue; }
    const a = sub(W(s), W(e)), b = sub(W(w), W(e)), n = norm(a) * norm(b);
    out.set(key, n > 1e-6 ? deg(Math.acos(Math.max(-1, Math.min(1, dot(a, b) / n)))) : null, all(s, e, w) * 0.7, hidden);
  }
  for (const [key, heel, toe] of [['leftFoot', 29, 31], ['rightFoot', 30, 32]]) {
    const a = P(heel), b = P(toe), q = all(heel, toe);
    out.set(key, Math.hypot(b.x - a.x, b.y - a.y) > 8 ? deg(Math.atan2(b.y - a.y, b.x - a.x)) : null, q, hidden, 'foot points at camera');
  }

  // Hand to nose. World coordinates keep the ratio stable when the torso turns; image distance is the fallback.
  const hands = [15, 16].filter(i => all(0, i) > 0);
  if (!hands.length || !sq) out.miss('handHead', 'hand, head or shoulders not visible');
  else {
    const useWorld = !!W(0), D = (i, j) => useWorld ? norm(sub(W(i), W(j))) : Math.hypot(P(i).x - P(j).x, P(i).y - P(j).y);
    const scale = D(11, 12), near = hands.map(i => [D(0, i), i]).sort((a, b) => a[0] - b[0])[0];
    out.set('handHead', scale > (useWorld ? 0.05 : 25) ? near[0] / scale : null, Math.min(sq, all(0, near[1])) * (useWorld ? 0.8 : 0.7), hidden);
  }
  return out;
}

/** True when the pose's nose sits in (or near) the face box; null when it cannot be judged. */
export function samePerson(face, pose) {
  if (!face?.length || !pose?.length || (pose[0].visibility ?? 0) < VISIBLE) return null;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of face) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
  const mx = (x1 - x0) * 0.4, my = (y1 - y0) * 0.4, n = pose[0];
  return n.x >= x0 - mx && n.x <= x1 + mx && n.y >= y0 - my && n.y <= y1 + my;
}

/**
 * Self-scan guard. A frame that may hold a second person yields no measurements at all;
 * repeated sightings end the scan. One-frame ghosts no longer kill a session as in V0.5.
 */
export class PersonGuard {
  constructor({ limit = 3, window = 1.5 } = {}) { this.limit = limit; this.window = window; this.hits = []; this.total = 0; }
  check(suspect, t) {
    this.hits = this.hits.filter(h => t - h <= this.window);
    if (suspect) { this.hits.push(t); this.total++; }
    return this.hits.length >= this.limit ? 'stop' : suspect ? 'withhold' : 'ok';
  }
}
