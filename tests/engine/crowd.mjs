// Simulated participants for auditing the tracker: true positions are known, so every reading that lands on the wrong
// person can be counted. Movement, missed detections, occlusion and noise are invented, not measured from real scans.
import { rng } from './synthetic.mjs';
export const W = 1280, H = 720;
const SKIN = [0.28, -0.24, 0.1]; // of a bare arm, on the same scale as clothing colours

export function crowd(seed, count, { seconds = 60, alike = 0.3, restless = 1, seated = 0, window = 0 } = {}) {
  // `window` = how uneven the light is from left to right: 1 = one side twice as bright as the other, and a little bluer.
  const r = rng(seed * 7919 + 13), side = r() < 0.5 ? -1 : 1, lit = x => { const u = window * side * (2 * x / W - 1); return [-0.06 * u, 0.1 * u, 0.175 * u]; }, gauss = s => s * (r() + r() + r() + r() - 2) * 1.732, colours = [];
  const people = Array.from({ length: count }, (_, i) => {
    // Some people wear nearly the same thing as someone else.
    colours[i] = i && r() < alike ? colours[Math.floor(r() * i)].map(v => v + gauss(0.04)) : [gauss(0.7), gauss(0.5), gauss(0.35)];
    if (seated) { // side by side, `seated` face sizes apart, swaying and now and then leaning towards a neighbour
      const size = 110 * (0.92 + 0.16 * r()), x0 = W / 2 + (i - (count - 1) / 2) * seated * 110, f = 0.15 + 0.35 * r(), p = 7 * r(), points = []; let lean = 3 + 12 * r(), side = r() < 0.5 ? -1 : 1;
      for (let t = 0; t < seconds + 6; t += 0.1) { if (t > lean + 1.5) { lean = t + 4 + 12 * r(); side = r() < 0.5 ? -1 : 1; } const push = t > lean ? Math.sin(Math.PI * (t - lean) / 1.5) * 0.3 * size * side : 0; points.push({ t, x: x0 + 0.1 * size * Math.sin(2 * Math.PI * f * t + p) + push, y: 230 + 8 * Math.sin(f * 4 * t + p) }); }
      return { size, points, look: colours[i] };
    }
    const size = 60 + 90 * r(), points = []; let t = 0, x = W * (i + 0.5) / count, y = 180 + 80 * r();
    while (t < seconds + 5) { points.push({ t, x, y }); const still = 1 + 5 * r() / restless; t += still; points.push({ t, x, y }); const nx = 90 + (W - 180) * r(), far = Math.abs(nx - x) / size, speed = 0.8 + 2.2 * r(); t += Math.max(far / speed, Math.sqrt(6 * far / 10)); // eased, at most 10 face sizes/s² (about 2 m/s²)
      x = nx; y += gauss(12); }
    points.push({ t: Math.max(t, seconds + 5), x, y });
    return { size, points, look: colours[i], eased: true };
  });
  const place = (p, t) => { const k = p.points.findIndex(q => q.t > t), a = p.points[k - 1], b = p.points[k], v = (t - a.t) / (b.t - a.t), u = p.eased ? v * v * (3 - 2 * v) : v; return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, size: p.size }; };
  /** What a detector reports at time t: noisy boxes with their true owner, minus hidden and missed people. */
  function observe(t, { noise = 0.05, sizeNoise = 0.05, miss = 0.03, rough = false } = {}) {
    const now = people.map(p => place(p, t)), out = [];
    now.forEach((a, i) => {
      const cover = now.some((b, j) => j !== i && b.size > a.size && Math.hypot(a.x - b.x, a.y - b.y) < 0.45 * b.size); if (cover || r() < miss) return;
      // A nearer body hides the chest: its clothes when close, its bare arm out to 1.7 face widths from its centre.
      const front = now.findIndex((b, j) => j !== i && b.size > a.size && Math.abs(a.x - b.x) < 1.7 * b.size), cover2 = front < 0 ? null : Math.abs(a.x - now[front].x) < 1.05 * now[front].size ? people[front].look : SKIN, look = people[i].look.map((v, k) => (cover2 ? 0.4 * v + 0.6 * cover2[k] : v) + gauss(0.08) + lit(a.x)[k]);
      out.push({ who: i, x: a.x + gauss(noise * a.size), y: a.y + gauss(noise * a.size), size: a.size * Math.exp(gauss(sizeNoise)), rough, look });
    });
    return out.sort(() => r() - 0.5);
  }
  return { people, observe, seconds };
}

/**
 * Follows a simulated crowd the way the app does: bodies 4-5 times a second, faces from people's crops in between.
 * Counts readings that reach the right person, the wrong person without any warning, or are flagged or withheld.
 */
export function follow(Tracker, scene, count, { clothes = true, rate = 18 } = {}) { // `rate`: looks per second; 5 is a slow phone
  const tr = new Tracker(count), owner = [], unsure = [], out = { right: 0, wrong: 0, flagged: 0, withheld: 0, falseStops: 0 }, written = []; let hits = [];
  tr.paced?.(count * 4 / 3 / rate);
  for (let t = 0, k = 0; t < scene.seconds; t += 1 / rate, k++) {
    const got = []; let stranger;
    if (k % 4 === 0) {
      const seen = scene.observe(t, { noise: 0.1, sizeNoise: 0.15, rough: true }), a = tr.observe(seen, t); stranger = a.stranger;
      a.slots.forEach((q, i) => { if (q.index < 0) return; got[i] = seen[q.index].who; if (clothes) tr.see(i, seen[q.index].look, t); });
    } else {
      const live = tr.indices().filter(i => tr.live(i, t)); if (!live.length) continue;
      const i = live[k % live.length], me = tr.live(i, t), half = me.size * 0.9, seen = scene.observe(t, { noise: 0.03 }).filter(b => Math.abs(b.x - me.x) < half && Math.abs(b.y - me.y) < half);
      const a = tr.observe(seen, t, { fill: false, sees: s => Math.abs(s.x - me.x) < half - 0.35 * s.size && Math.abs(s.y - me.y) < half - 0.35 * s.size ? 1 : 0 }); stranger = a.stranger; if (a.slots[i].index >= 0) got[i] = seen[a.slots[i].index].who;
    }
    hits = hits.filter(h => t - h < 3); if (stranger) hits.push(t); if (hits.length >= 3) { out.falseStops++; hits = []; }
    const unclear = tr.indices().map(i => tr.unclear(i, t)), done = tr.review(t); for (const d of done) {
      // The app marks earlier readings as unsure when a doubt reaches back to them.
      if (!d.sure || d.moved) for (const w of written) if (w.i === d.slot && w.t >= (d.from ?? Infinity) && w.as !== 'flagged') { out[w.as]--; out.flagged++; w.as = 'flagged'; }
      unsure[d.slot] = !d.sure;
    }
    got.forEach((who, i) => { if (who == null) return; owner[i] ??= who; if (unclear[i] || done.some(d => d.slot === i)) out.withheld++; else if (unsure[i]) out.flagged++; else { const as = owner[i] === who ? 'right' : 'wrong'; out[as]++; written.push({ i, t, as }); } });
  }
  return out;
}
/** Totals over many random scenes, as shares of all readings. */
export function audit(Tracker, count, { scenes = 40, first = 1, clothes = true, rate = 18, ...scene } = {}) {
  const sum = { right: 0, wrong: 0, flagged: 0, withheld: 0, falseStops: 0 }; for (let seed = first; seed < first + scenes; seed++) { const s = follow(Tracker, crowd(seed, count, scene), count, { clothes, rate }); for (const k in sum) sum[k] += s[k]; }
  const n = sum.right + sum.wrong + sum.flagged + sum.withheld; return { right: sum.right / n, wrong: sum.wrong / n, flagged: sum.flagged / n, withheld: sum.withheld / n, falseStops: sum.falseStops };
}
