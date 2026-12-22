// Keeps 1-4 consenting participants apart by position from frame to frame.
// Slots are places in this scan, not identities: there is no face recognition, by design. When position
// cannot settle who is who, readings are withheld or the baseline is restarted instead of guessing.
import { samePerson } from './pose.js';

export const MAX_PEOPLE = 4;
const LIVE = 1; // seconds a slot is matched by motion before it counts as lost

function box(points, aspect) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of points) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
  return { x: (x0 + x1) / 2 * aspect, y: (y0 + y1) / 2, size: Math.max((x1 - x0) * aspect, y1 - y0, 1e-6) };
}
/** Distance in face sizes, plus a penalty for a sudden change of size. */
const cost = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) / Math.max(a.size, b.size) + Math.abs(Math.log(a.size / b.size));

export class PeopleTracker {
  constructor(count) { this.slots = Array.from({ length: count }, () => null); }
  /**
   * Returns one entry per slot: { face: index or -1, unclear, first, restart }.
   * `unclear`: two people overlap, so readings may be swapped. `restart`: a returning person may not be the same one.
   */
  assign(faces, t, aspect = 4 / 3) {
    const boxes = faces.map(f => box(f, aspect)), out = this.slots.map(() => ({ face: -1, unclear: false, first: false, restart: false }));
    const live = this.slots.map((s, i) => s && t - s.t <= LIVE ? i : -1).filter(i => i >= 0);
    // At most 4 slots and 5 faces, so trying every pairing is cheap and exact.
    let best = { score: Infinity, pairs: [] };
    const search = (k, used, score, pairs) => {
      if (score >= best.score) return;
      if (k === live.length) { best = { score, pairs }; return; }
      const slot = this.slots[live[k]], gate = 0.9 + 2 * (t - slot.t);
      boxes.forEach((b, f) => { const c = cost(slot, b); if (!used.includes(f) && c <= gate) search(k + 1, [...used, f], score + c, [...pairs, [live[k], f]]); });
      search(k + 1, used, score + 10, pairs);
    };
    search(0, [], 0, []);
    for (const [i, f] of best.pairs) out[i].face = f;
    for (const [i, f] of best.pairs) for (const [j, h] of best.pairs) if (i < j) {
      const kept = cost(this.slots[i], boxes[f]) + cost(this.slots[j], boxes[h]), swapped = cost(this.slots[i], boxes[h]) + cost(this.slots[j], boxes[f]);
      if (swapped - kept < 0.35) out[i].unclear = out[j].unclear = true;
    }
    // Remaining faces are newcomers or people coming back. Left-most in the mirrored preview goes first.
    const taken = new Set(best.pairs.map(p => p[1]));
    const rest = boxes.map((b, f) => ({ b, f })).filter(x => !taken.has(x.f)).sort((a, b) => b.b.x - a.b.x);
    for (const { b, f } of rest) {
      const open = this.slots.map((s, i) => i).filter(i => out[i].face < 0 && !live.includes(i));
      if (!open.length) break;
      const lost = open.filter(i => this.slots[i]).sort((i, j) => cost(this.slots[i], b) - cost(this.slots[j], b)), fresh = open.filter(i => !this.slots[i]);
      const i = lost.length && (!fresh.length || cost(this.slots[lost[0]], b) < 1.5) ? lost[0] : fresh[0];
      out[i].face = f; out[i].first = !this.slots[i]; out[i].restart = !!this.slots[i] && open.length > 1;
    }
    out.forEach((o, i) => { if (o.face >= 0) this.slots[i] = { ...boxes[o.face], t }; });
    return out;
  }
}

/** Gives each participant's face its own body. Returns a pose index per face, or -1. Unmatched bodies are dropped. */
export function matchBodies(faces, poses) {
  const pairs = [];
  faces.forEach((f, i) => { if (f) poses.forEach((p, j) => {
    if (samePerson(f, p) !== true) return;
    const b = box(f, 1); pairs.push([Math.hypot(p[0].x - b.x, p[0].y - b.y) / b.size, i, j]);
  }); });
  const out = faces.map(() => -1), used = new Set();
  for (const [, i, j] of pairs.sort((a, b) => a[0] - b[0])) if (out[i] < 0 && !used.has(j)) { out[i] = j; used.add(j); }
  return out;
}
