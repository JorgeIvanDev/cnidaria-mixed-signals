// Runs a whole scan without a browser: simulated people walk, talk and hide; pictures are taken at real frame times,
// "models" take time to answer and miss faces that are too small or covered; sound arrives in late, uneven blocks.
// Every person has a known head tilt, so a reading on the wrong person is always visible. Invented, not real, people.
import { Scan } from '../../src/engine/scan.js';
import { body, face, matrix, rng, shapes } from './synthetic.mjs';

export const TILT = [10, -10, 20, -20, 0];
export const talking = t => t > 5.5 && Math.sin(t * 7.3) + Math.sin(t * 4.1 + 1) > 0.55;
const at = (v, t) => typeof v === 'function' ? v(t) : v;

/** people: [{ x, y, size, look, talks, laughs, from, until }]; x, y, size may be functions of time (pixels). */
export function simulate(people, { seconds = 30, agreed = people.length, W = 1280, H = 720, faceMs = 8, poseMs = 20, fps = 30, background = true, bodies = true, sound = true, seed = 1, fail = () => false, clarity = null, window = 0, miss = 0.02 } = {}) {
  const r = rng(seed), log = [], events = [], jitter = s => s * (r() + r() + r() - 1.5) * 1.15;
  const scan = new Scan({ people: agreed, seconds, background, log: x => log.push(x), emit: (name, detail) => events.push([name, detail]), classify: x => {
    // Speech is a 200 Hz tone and laughter a 600 Hz tone in this world; the stub listens to what it is given.
    let e = 0, z = 0; for (let i = 1; i < x.length; i++) { e += x[i] * x[i]; if (x[i] * x[i - 1] < 0) z++; } const loud = Math.sqrt(e / x.length) > 0.02, high = z > 500 && z < 2500;
    return [{ classifications: [{ categories: Object.entries({ Speech: loud && !high ? 0.8 : 0.01, Laughter: loud && high ? 0.3 : 0.001, Silence: loud ? 0 : 0.9 }).map(([categoryName, score]) => ({ categoryName, score })) }] }];
  } });
  const now = t => people.map((p, i) => ({ i, p, x: at(p.x, t), y: at(p.y ?? 200, t), size: at(p.size ?? 100, t), here: t >= (p.from ?? 0) && t < (p.until ?? 1e9), mouth: p.laughs && t > 16 && t < 23 ? 2 : p.talks && talking(t) ? 1.6 : 0.3 })).filter(q => q.here);
  const shown = (all, q) => !all.some(o => o !== q && o.size > q.size && Math.hypot(o.x - q.x, o.y - q.y) < 0.45 * o.size) && r() > miss;
  const looks = (all, q) => { const front = all.find(o => o !== q && o.size > q.size && Math.abs(o.x - q.x) < 1.2 * o.size), v = q.p.look || [0, 0, 0], u = window * (2 * q.x / W - 1), lit = [-0.06 * u, 0.1 * u, 0.175 * u]; return v.map((c, k) => (front ? 0.4 * c + 0.6 * (front.p.look || [0, 0, 0])[k] : c) + lit[k] + jitter(0.06)); }; // `window`: light from one side
  let judged = -9;
  const answer = job => {
    const all = now(job.at);
    if (job.kind === 'pose') {
      const seen = bodies ? all.filter(q => q.size > 45 && shown(all, q)) : [], out = seen.map(q => { const b = body(), put = (k, dx, dy) => { b.lm[k] = { ...b.lm[k], x: (q.x + dx * q.size + jitter(4)) / W, y: (q.y + dy * q.size + jitter(4)) / H }; }; put(0, 0, 0); put(7, 0.37, 0); put(8, -0.37, 0); put(11, 0.8, 1.15); put(12, -0.8, 1.15); put(23, 0.4, 3.3); put(24, -0.4, 3.3); return b; });
      return { poses: out.map(b => b.lm), worlds: out.map(b => b.world), looks: seen.map(q => looks(all, q)), ms: poseMs };
    }
    const judge = clarity && job.at - judged > 0.5; if (judge) judged = job.at; // as in vision.js: twice a second
    const views = job.views.map(v => {
      const w = v ? v.side : W, h = v ? v.side : H, ox = v ? v.x : 0, oy = v ? v.y : 0;
      const seen = all.filter(q => q.size / w > 0.11 && q.x > ox + 0.2 * q.size && q.x < ox + w - 0.2 * q.size && q.y > oy + 0.2 * q.size && q.y < oy + h - 0.2 * q.size && shown(all, q)).sort(() => r() - 0.5).slice(0, agreed + 1);
      return { faces: seen.map(q => face({ roll: TILT[q.i], mouth: q.mouth, scale: q.size / 17.6, w, h, cx: (q.x - ox) / w, cy: (q.y - oy) / h, noise: () => jitter(0.004 * q.size) })), shapes: seen.map(q => shapes(q.p.laughs && job.at > 16 && job.at < 23 ? { mouthSmileLeft: 0.8, mouthSmileRight: 0.8 } : {})), matrices: seen.map(q => matrix(0, 0, TILT[q.i])), ...(judge ? { clarity: seen.map(() => clarity(job.at)) } : {}) };
    });
    return { views, ms: faceMs * job.views.length };
  };
  const RATE = 48000, BLOCK = 2048; let frame = 0, phase = 0, phase2 = 0, wait = null, picture = -1; const late = [];
  const hear = t => { // blocks reach the page up to 40 ms after they end
    while ((frame + BLOCK) / RATE <= t) {
      const x = new Float32Array(BLOCK), noisy = now(frame / RATE);
      for (let i = 0; i < BLOCK; i++) { const q = (frame + i) / RATE; phase += 200 / RATE; phase2 += 600 / RATE; x[i] = (r() - 0.5) * 0.002 + (noisy.some(o => o.p.talks) && talking(q) ? 0.2 * Math.sin(2 * Math.PI * phase) : 0) + (noisy.some(o => o.p.laughs) && q > 16 && q < 23 && (q * 5) % 1 < 0.5 ? 0.2 * Math.sin(2 * Math.PI * phase2) : 0); }
      late.push([x, frame, (frame + BLOCK) / RATE + 0.04 * r() ** 3]); frame += BLOCK;
    }
    while (late.length && late[0][2] <= t) { const [x, f] = late.shift(); scan.hear(x, f, RATE, t); }
  };
  let t = 0;
  for (; t < seconds && !scan.ended; t += 1 / 60) {
    if (sound) hear(t);
    if (wait && t >= wait.due) { const w = wait; wait = null; if (w.failed) scan.pictureFailed(w.job); else scan.picture(w.job, w.result, t); }
    const f = Math.floor(t * fps); if (!wait && f > picture && !scan.ended) { const job = scan.next(t * 1000, f / fps, t, W, H); if (job) { picture = f; const failed = fail(job, t), result = failed ? null : answer(job); wait = { job, result, failed, due: t + (failed ? 10 : result.ms) / 1000 + 0.012 }; } }
    scan.tick(t);
  }
  scan.finish(t); return { scan, log, events, ended: t };
}

/** Every reading with its owner checked: { right, wrong, unsure } per person. */
export function owners(scan) {
  return scan.people.map((p, i) => { const out = { right: 0, wrong: 0, unsure: 0, wrongUnsure: 0 }; for (const r of p.rows) if (Number.isFinite(r.headTilt)) { const ok = Math.abs(r.headTilt - TILT[i]) < 5; if (r.unsure) { out.unsure++; if (!ok) out.wrongUnsure++; } else out[ok ? 'right' : 'wrong']++; } return out; });
}
