// Keeps 1-4 consenting participants apart from frame to frame.
//
// Slots are places in this scan, not identities: there is no face recognition, by design. Every observation is matched
// by weighing all ways to explain it, including "she is hidden" and "he came back". When a second explanation fits
// nearly as well, the slots involved are tied in a "knot" and their readings withheld until clothing colour settles it.
// If that takes too long they are reported as unsure, so the app can leave their readings out of the summaries, but the
// knot stays open and the doubt is lifted as soon as the clothing does settle it.
// Colours are kept in memory for this scan only.
import { median } from './math.js';

export const MAX_PEOPLE = 4;
const LIVE = 1; // seconds a slot counts as present after it was last seen, on a device that looks often enough
const FRESH = 0.5; // seen this recently, so the person cannot also be somewhere else
const SPEED = 5, SURGE = 8; // fastest head movement considered possible (face sizes per second), and how quickly it can start
const CALM = 2; // seconds after which someone who stopped moving is no longer expected to leap
const MARGIN = 0.6; // explanations this close in cost cannot be told apart
const UNKNOWN = 0.6, EXTRA = 1.2; // cost of calling a head a newcomer, or an extra person when all places are known
const HIDDEN = 0.55, TOUCH = 0.35; // heads closer than this partly cover each other; closer than this, one hides the other
const CLEAR = 1.25; // far enough apart to tell places from each other
const ROOM = 2.2; // far enough apart that a neighbour's shoulder or bare arm (1.7 face widths from their middle) does not cover the chest (0.3 wide)
const BRIEF = 0.8; // seconds for which "they kept moving that way" is good evidence
const SAME = 0.4, OTHER = 0.55, DISTINCT = 0.4, APART = 0.45; // clothing colour distances: same person, someone else, needed advantage over other explanations, clothes that differ at all
const SHADE = 0.35; // brightness that a window on one side can add or take away (four times as bright, on this scale)
const PATIENCE = 2.5, LOOKS = 3; // seconds before saying so, and views needed

const gap = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) / Math.max(a.size, b.size);
/** Difference in clothing: two hue values, and brightness beyond what uneven light explains. */
const lookGap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], Math.max(0, Math.abs(a[2] - b[2]) - SHADE));
const typical = looks => looks[0].map((_, k) => median(looks.map(l => l[k])));
/** Number of heads that are really separate; detectors sometimes report one person twice. */
export const distinct = boxes => boxes.filter((b, i) => !boxes.slice(0, i).some(a => gap(a, b) < 0.5)).length;

/**
 * How readily someone is expected to move, 0.25-1. Someone who has been sitting still rarely leaps, so a second without
 * a look is no reason to think that neighbours traded chairs. Matters most on slow devices, where looks are far apart.
 * It only keeps needless doubts away. It never clears one: still people do get up and walk.
 */
const eager = s => Math.min(1, 0.25 + 0.5 * s.lively);
/**
 * How hard it is to believe that person `s`, last seen as described, is now head `b`. 0 = exactly as expected,
 * around 1 = a sudden strong movement, Infinity = not possible. Measured in face sizes.
 */
function strain(s, b, t) {
  const rough = s.rough || b.rough, noise = rough ? 0.5 : 0.35, dt = Math.max(0, t - s.t), glide = Math.min(Math.hypot(s.vx, s.vy), SPEED) * Math.min(dt, 0.6), resize = (rough ? 0.2 : 1) * Math.abs(Math.log(s.size / b.size));
  // Likely and possible are different questions: a surprising move must not turn a participant into a stranger.
  if (gap(s, b) + resize > 0.9 + SPEED * dt) return Infinity;
  // People tend to keep going the way they were going, but may stop or turn.
  const ahead = { x: s.x + s.vx * s.size * Math.min(dt, 0.6), y: s.y + s.vy * s.size * Math.min(dt, 0.6), size: s.size };
  return (gap(ahead, b) + resize) / (noise + 0.5 * glide + eager(s) * Math.min(SPEED * dt, SURGE / 2 * dt * dt));
}
/** Cheapest way to give each place to a different person, how much better it is than the runner-up, and all plans. */
function match(places, people, price) {
  const plans = [], search = (n, used, cost, map) => { if (n === places.length) { plans.push({ cost, map }); return; } for (const p of people) if (!used.includes(p)) search(n + 1, [...used, p], cost + price(places[n], p), new Map(map).set(places[n], p)); };
  search(0, [], 0, new Map()); plans.sort((a, b) => a.cost - b.cost); return { best: plans[0], lead: plans.length > 1 ? plans[1].cost - plans[0].cost : Infinity, plans };
}

export class PeopleTracker {
  constructor(count) {
    this.slots = Array.from({ length: count }, () => null);
    this.looks = Array.from({ length: count }, () => []); // recent clothing colours, only from unobstructed views
    this.knots = [];
    this.odd = Array.from({ length: count }, () => []); // latest clothing views, if they look like someone else's
    this.worn = []; this.apart = []; // when each slot's clothing last matched, and when it was last well away from everyone
    this.mixed = Array.from({ length: count }, () => []); // when two people could last have traded places
    this.unsure = new Set(); // slots already reported as unsure
    this.met = null; this.greeted = 0; // when the first head was seen, and in how many whole views since
    this.hold = LIVE; // longer on slow devices, see `paced`
  }
  /** `turn`: seconds between two looks at the same person. One missed look must not make someone count as gone. */
  paced(turn) { this.hold = Math.min(2.5, Math.max(LIVE, 2.5 * turn)); }
  live(i, t) { const s = this.slots[i]; return s && t - s.t <= this.hold ? s : null; }
  fresh(i, t) { const s = this.slots[i]; return s && t - s.t <= FRESH ? s : null; }
  indices() { return this.slots.map((_, i) => i); }

  /** Whether person j may be within this many face sizes of `b` by now, given when they were last seen and how they move. */
  near(j, b, room, t) { return gap(this.slots[j], b) < room + this.reach(j, t); }
  /** How far person i may have moved since they were last seen, in face sizes. */
  reach(i, t) { const s = this.slots[i], dt = t - s.t; return eager(s) * Math.min(SPEED * dt, SURGE / 2 * dt * dt); }
  strain(i, b, t) {
    const v = strain(this.slots[i], b, t);
    return this.live(i, t) ? v : Math.min(1, v); // someone who left can come back anywhere
  }
  /** Every way to match known people with these heads, with its cost. At most 501 for 4 people and 5 heads. */
  explain(boxes, t, sees) {
    const known = this.indices().filter(i => this.slots[i]), spare = known.length < this.slots.length ? UNKNOWN : EXTRA, plans = [];
    // Not seeing someone is surprising if they were there a moment ago and this view should show them, and for longer
    // while everyone around is still. When someone nearby moves, they may simply have stepped in front.
    const missing = i => sees(this.slots[i]) * Math.max(0.1, 1 - (t - this.slots[i].t) / 0.6 * Math.max(...known.filter(j => gap(this.slots[i], this.slots[j]) < 3).map(j => eager(this.slots[j]))));
    const search = (n, used, cost, map) => {
      if (n === known.length) { plans.push({ cost: cost + spare * (boxes.length - used.length), map }); return; }
      const i = known[n]; search(n + 1, used, cost + missing(i), map);
      boxes.forEach((b, f) => { if (used.includes(f)) return; const v = this.strain(i, b, t); if (v < Infinity) search(n + 1, [...used, f], cost + v, new Map(map).set(i, f)); });
    };
    search(0, [], 0, new Map()); return plans.sort((a, b) => a.cost - b.cost);
  }

  /**
   * Takes in the heads found in one view: the whole scene, part of it, or one person's crop.
   * `sees(slot)` says how surely this view would show that person (0-1). `fill` lets heads take places never used.
   * Returns { slots: [{ index of head or -1, first }], stranger }.
   */
  observe(boxes, t, { sees = () => 1, fill = true } = {}) {
    const all = this.indices(), [best, ...others] = this.explain(boxes, t, sees), out = all.map(i => ({ index: best.map.get(i) ?? -1, first: false }));
    for (const p of others) { if (p.cost >= best.cost + MARGIN) break; const differ = all.filter(i => p.map.get(i) !== best.map.get(i)); if (differ.length) this.tie(differ, t); }
    // Someone reappearing could be anyone close by, anyone who may have come close since they were last seen, or anyone else who is out of view.
    for (const [i, f] of best.map) if (!this.live(i, t)) this.tie([i, ...all.filter(j => j !== i && this.slots[j] && (this.live(j, t) ? this.near(j, boxes[f], 1.5, t) : !best.map.has(j)))], t);
    for (const i of all) for (const j of all) if (i < j && this.slots[i] && this.slots[j] && this.near(j, this.slots[i], 1 + this.reach(i, t), t)) this.mixed[i][j] = this.mixed[j][i] = t;
    const left = boxes.map((b, f) => ({ b, f })).filter(x => ![...best.map.values()].includes(x.f)).sort((p, q) => q.b.x - p.b.x); // left-most in the mirrored preview first
    // People accounted for: heads in view, plus anyone seen elsewhere a moment ago who cannot be one of them.
    const elsewhere = all.filter(i => out[i].index < 0 && this.fresh(i, t) && !left.some(x => this.strain(i, { ...x.b, size: this.slots[i].size }, t) < Infinity)).length;
    const stranger = distinct(boxes) + (this.knots.length ? 0 : elsewhere) > all.length;
    // Numbers run left to right as seen in the preview, so give everyone a moment to be seen together first.
    if (boxes.length) this.met ??= t; if (fill && boxes.length) this.greeted++;
    const wait = t - (this.met ?? t), settling = this.slots.every(s => !s) && boxes.length < all.length && (wait < 1.5 || this.greeted < 4 && wait < 3); // slow devices need longer for a few views
    if (fill && !settling) for (const { f } of left) { const i = all.find(j => !this.slots[j] && out[j].index < 0); if (i === undefined) break; out[i] = { index: f, first: true }; }
    out.forEach((o, i) => { if (o.index >= 0) this.update(i, boxes[o.index], t); });
    all.forEach(i => { if (out[i].index >= 0 && !all.some(j => j !== i && this.live(j, t) && gap(this.slots[i], this.slots[j]) < 2)) this.apart[i] = t; });
    return { slots: out, stranger };
  }
  update(i, box, t) {
    const old = this.slots[i], { x, y, size, rough = false } = box, dt = old ? t - old.t : 0; let vx = 0, vy = 0;
    if (old && dt < LIVE) { // smoothed velocity, so detector noise does not look like movement
      const k = Math.min(1, dt / 0.4); vx = old.vx + k * ((x - old.x) / size / Math.max(dt, 0.05) - old.vx); vy = old.vy + k * ((y - old.y) / size / Math.max(dt, 0.05) - old.vy);
    }
    const jitter = (rough ? 0.25 : 0.08) / Math.max(dt, 0.05), lively = Math.max(Math.hypot(vx, vy) - jitter, (old?.lively ?? SPEED) * Math.exp(-dt / CALM)); // quick to rise, slow to fall
    // A precise face box is better than a body-derived one; let the latter only keep the slot alive.
    this.slots[i] = rough && old && !old.rough && dt < FRESH && gap(old, box) < 0.5 ? { ...old, t } : { x, y, size, rough, t, vx, vy, lively };
  }

  /** Clothing colour of slot i, from a view of the body. Ignored while anyone stands close enough to cover it. */
  see(i, look, t) {
    if (!look || this.indices().some(j => j !== i && this.live(j, t) && this.near(j, this.slots[i], ROOM, t))) return;
    const knot = this.knots.find(k => k.members.has(i));
    if (knot) { const list = knot.now.get(i) || []; list.push(look); knot.now.set(i, list); return; }
    const rival = this.rival(i, look);
    if (rival === null) { this.odd[i] = []; this.worn[i] = t; this.looks[i].push(look); if (this.looks[i].length > 15) this.looks[i].shift(); return; }
    // Repeatedly in someone else's clothes: these two may have traded places unnoticed. That needs a moment when they could
    // have, and both to look exchanged, or the other to be out of view. One alone is more likely covered by a neighbour's arm.
    this.odd[i].push(look); const other = this.odd[rival].length, matched = Math.min(this.worn[i] ?? t, this.worn[rival] ?? t);
    if (!(this.mixed[i][rival] >= matched) || (this.live(rival, t) ? !other || this.odd[i].length + other < 3 : this.odd[i].length < 3)) return;
    this.tie([i, rival], t, { from: matched, clothes: true }); // doubt everything since the clothes last matched
    const { now } = this.knots.find(k => k.members.has(i)); for (const m of [i, rival]) { if (this.odd[m].length) now.set(m, this.odd[m]); this.odd[m] = []; }
  }
  /** The person whose clothes this view shows, if they are clearly not those of slot i. Otherwise null. */
  rival(i, look) {
    const known = j => this.looks[j].length >= LOOKS; if (!known(i) || lookGap(look, typical(this.looks[i])) <= OTHER) return null;
    return this.indices().filter(j => j !== i && known(j)).map(j => ({ j, d: lookGap(look, typical(this.looks[j])) })).filter(x => x.d < SAME).sort((a, b) => a.d - b.d)[0]?.j ?? null;
  }
  /**
   * Puts the identity of these slots in doubt. Joining an existing knot restarts its evidence. A mistake can slip in just
   * before anyone notices, so the doubt reaches back to `from`: when these people were last well apart, at most a second.
   * Kept per person, because someone who joins an old doubt was fine until then.
   */
  tie(members, t, { from = Math.max(t - 1, Math.min(...members.map(i => this.apart[i] ?? t))), clothes = false } = {}) {
    const all = new Set(members), before = new Map(members.map(i => [i, { ...this.slots[i] }])), since = new Map(members.map(i => [i, from])); // where they were while still certain
    // Someone who simply came back, and whose clothing was never seen, cannot be checked: assume the same person.
    if (all.size === 1 && this.looks[members[0]].length < LOOKS) return;
    this.knots = this.knots.filter(k => { if (![...k.members].some(i => all.has(i))) return true; for (const i of k.members) { all.add(i); before.set(i, k.before.get(i)); since.set(i, Math.min(k.from.get(i), since.get(i) ?? Infinity)); } clothes ||= k.clothes; return false; });
    this.knots.push({ members: all, since: t, from: since, clothes, now: new Map(), before });
  }
  /** Why slot i cannot be measured right now, or null. */
  unclear(i, t) {
    if (!this.unsure.has(i) && this.knots.some(k => k.members.has(i))) return 'checking who is who';
    return this.indices().some(j => j !== i && this.live(i, t) && this.live(j, t) && gap(this.slots[i], this.slots[j]) < HIDDEN) ? 'people overlapping' : null;
  }

  /**
   * Settles knots whose members have separated. Returns [{ slot, sure, moved, since, from, alone }] when something changes. When
   * clothing shows that two people swapped, their slots are exchanged, so a slot number keeps meaning the same person.
   */
  review(t) {
    const out = [];
    for (const k of [...this.knots]) {
      const here = [...k.members].filter(i => this.live(i, t)), waited = t - k.since; if (!here.length) continue; // all gone; checked again on return
      const close = here.some(i => here.some(j => i < j && gap(this.slots[i], this.slots[j]) < CLEAR)), ready = !close && here.every(i => (k.now.get(i)?.length || 0) >= LOOKS), byMotion = k.clothes ? null : this.follow(k, here, t); // the clothes already contradicted the motion
      if (!byMotion && !ready && waited < PATIENCE) continue;
      const sure = byMotion || this.settle(k, here, ready);
      if (here.every(i => sure.has(i))) { this.knots.splice(this.knots.indexOf(k), 1); out.push(...this.release(k, sure)); continue; }
      // Not settled. Say so once, keep looking with the newest views only.
      for (const list of k.now.values()) if (list.length > 6) list.splice(0, list.length - 6);
      for (const i of k.members) if (!this.unsure.has(i)) { this.unsure.add(i); out.push({ slot: i, sure: false, moved: false, since: k.since, from: k.from.get(i), alone: k.members.size === 1 }); }
    }
    return out;
  }
  /** After a brief doubt, once everyone is seen in one picture again: could they have traded places? The map, if not. */
  follow(k, here, t) {
    if (k.members.size < 2 || here.length < k.members.size || t <= k.since || here.some(i => this.slots[i].t !== t || t - k.before.get(i).t > BRIEF) || here.some(i => here.some(j => i < j && gap(this.slots[i], this.slots[j]) < TOUCH))) return null;
    const { best, lead } = match(here, [...k.members], (place, person) => strain({ ...k.before.get(person), lively: SPEED }, this.slots[place], t));
    return lead > MARGIN && best.cost < here.length ? best.map : null;
  }
  /** Which known person's clothing is at each visible place? Returns a Map from place to person, only certain ones. */
  settle(k, here, ready) {
    const known = [...k.members].every(i => this.looks[i].length >= LOOKS), sure = new Map(), one = k.members.size === 1;
    if (!ready || !known) return one ? new Map([[here[0], here[0]]]) : sure; // nothing to compare
    const now = new Map(here.map(i => [i, typical(k.now.get(i))])), was = new Map([...k.members].map(i => [i, typical(this.looks[i])])), fit = (place, person) => lookGap(now.get(place), was.get(person));
    // Alone, only a clear mismatch matters: it means someone else may have taken the place.
    if (one) return fit(here[0], here[0]) < OTHER ? new Map([[here[0], here[0]]]) : sure;
    const { best, plans } = match(here, [...k.members], fit), rivals = plans.filter(p => p.cost < best.cost + DISTINCT);
    // A place is certain when the match is good, every plan that fits nearly as well agrees about it, and the others wear
    // something clearly different to begin with. Without that last test the light in the room decides: people in similar
    // clothes who trade places look as if they had not, because the bright side stays bright.
    const apart = (p, q) => lookGap(was.get(p), was.get(q)) > APART;
    for (const [place, person] of best.map) if (fit(place, person) < SAME && rivals.every(p => p.map.get(place) === person) && [...k.members].every(q => q === person || apart(q, person))) sure.set(place, person);
    return sure;
  }
  /** Every visible place is certain: give each person their own slot back. Those not in view keep the places left over. */
  release(k, sure) {
    const members = [...k.members], old = new Map(members.map(i => [i, this.slots[i]])), from = new Map([...sure].map(([place, person]) => [person, place])), spare = members.filter(i => !sure.has(i));
    for (const p of members.filter(p => !from.has(p))) from.set(p, spare.includes(p) ? spare.splice(spare.indexOf(p), 1)[0] : null);
    for (const [p, place] of from) if (place === null) from.set(p, spare.shift());
    return members.map(p => { this.slots[p] = old.get(from.get(p)); this.unsure.delete(p); return { slot: p, sure: true, moved: from.get(p) !== p, since: k.since, from: k.from.get(p) }; });
  }
}
