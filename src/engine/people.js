// Keeps 1-4 consenting participants apart by position from frame to frame.
// Slots are places in this scan, not identities: there is no face recognition, by design. When position
// cannot settle who is who, readings are withheld or the baseline is restarted instead of guessing.
export const MAX_PEOPLE = 4;
const LIVE = 1; // seconds a slot is matched by motion before it counts as lost
const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) / Math.max(a.size, b.size);
/** Distance in face sizes, plus a penalty for a sudden change of size. Body-derived sizes are rough, so weigh them less. */
const cost = (a, b) => gap(a, b) + (a.rough || b.rough ? 0.2 : 1) * Math.abs(Math.log(a.size / b.size));

export class PeopleTracker {
  constructor(count) { this.slots = Array.from({ length: count }, () => null); this.tangled = new Set(); }
  live(i, t) { const s = this.slots[i]; return s && t - s.t <= LIVE ? s : null; }
  allLive(t) { return this.slots.every((_, i) => this.live(i, t)); }

  /**
   * Whole-scene observation: every head visible now. Returns one entry per slot, { index or -1, first, restart },
   * plus `unplaced`: heads that belong to no participant.
   */
  assign(boxes, t) {
    const out = this.slots.map(() => ({ index: -1, first: false, restart: false }));
    const live = this.slots.map((_, i) => i).filter(i => this.live(i, t));
    // At most 4 slots and 5 heads, so trying every pairing is cheap and exact.
    let best = { score: Infinity, pairs: [] };
    const search = (k, used, score, pairs) => {
      if (score >= best.score) return;
      if (k === live.length) { best = { score, pairs }; return; }
      const slot = this.slots[live[k]], gate = 0.9 + 2 * (t - slot.t);
      boxes.forEach((b, f) => { const c = cost(slot, b); if (!used.includes(f) && c <= gate) search(k + 1, [...used, f], score + c, [...pairs, [live[k], f]]); });
      search(k + 1, used, score + 10, pairs);
    };
    search(0, [], 0, []);
    for (const [i, f] of best.pairs) out[i].index = f;
    // Remaining heads are newcomers or people coming back. Left-most in the mirrored preview goes first.
    const taken = new Set(best.pairs.map(p => p[1])), rest = boxes.map((b, f) => ({ b, f })).filter(x => !taken.has(x.f)).sort((a, b) => b.b.x - a.b.x);
    let unplaced = 0;
    for (const { b, f } of rest) {
      const open = this.slots.map((_, i) => i).filter(i => out[i].index < 0 && !live.includes(i));
      if (!open.length) { unplaced++; continue; }
      const lost = open.filter(i => this.slots[i]).sort((i, j) => cost(this.slots[i], b) - cost(this.slots[j], b)), fresh = open.filter(i => !this.slots[i]);
      const i = lost.length && (!fresh.length || cost(this.slots[lost[0]], b) < 1.5) ? lost[0] : fresh[0];
      out[i].index = f; out[i].first = !this.slots[i]; out[i].restart = !!this.slots[i] && open.length > 1;
    }
    out.forEach((o, i) => { if (o.index >= 0) this.update(i, boxes[o.index], t); });
    return { slots: out, unplaced };
  }
  update(i, box, t) {
    const old = this.slots[i];
    // A precise face box is better than a body-derived one; let the latter only keep the slot alive.
    this.slots[i] = box.rough && old && !old.rough && t - old.t < 0.5 && gap(old, box) < 0.5 ? { ...old, t } : { ...box, t };
  }

  /**
   * Faces found in slot i's own crop. A face nearer to another participant is never credited to this one, which is
   * how a neighbour leaning in would otherwise corrupt the readings.
   */
  claim(i, boxes, t) {
    const me = this.live(i, t); if (!me) return { index: -1, strangers: boxes.length };
    let index = -1, best = 0.9 + 2 * (t - me.t), strangers = 0;
    boxes.forEach((b, k) => {
      const mine = cost(me, b), other = Math.min(Infinity, ...this.slots.map((s, j) => j !== i && this.live(j, t) ? cost(s, b) : Infinity));
      if (other < mine) return;
      if (mine < best) { if (index >= 0) strangers++; best = mine; index = k; } else if (mine > 1.2) strangers++;
    });
    if (index >= 0) this.update(i, boxes[index], t);
    return { index, strangers };
  }

  /** Slots whose heads are too close to be told apart by position. */
  overlapping(t) {
    const out = new Set();
    for (let i = 0; i < this.slots.length; i++) for (let j = i + 1; j < this.slots.length; j++) { const a = this.live(i, t), b = this.live(j, t); if (a && b && gap(a, b) < 0.75) { out.add(i); out.add(j); } }
    return out;
  }
  /** Slots that just came out of an overlap: they may have swapped, so what was learned about them is void. */
  untangled(t) {
    const now = this.overlapping(t), done = [...this.tangled].filter(i => !now.has(i)); this.tangled = now; return done;
  }
}
