import test from 'node:test';
import assert from 'node:assert/strict';
import { PeopleTracker, distinct } from '../../src/engine/people.js';
import { cropFor, faceBox, fromCrop, headBox, inCrop, tiles } from '../../src/engine/roi.js';
import { measureFace } from '../../src/engine/face.js';
import { corroborateGroup } from '../../src/engine/laughter.js';
import { audit, crowd, follow } from './crowd.mjs';
import { body, face, rng, shapes } from './synthetic.mjs';
const at = (x, y = 200, size = 80) => ({ x, y, size }), ids = a => a.slots.map(s => s.index), RED = [0.7, -0.1, 0], BLUE = [-0.5, 0.4, -0.1];

test('four moving people keep their slots although detections arrive in random order', () => {
  const tr = new PeopleTracker(4), r = rng(11), base = [1090, 790, 490, 190];
  for (let k = 0; k < 300; k++) {
    const order = [0, 1, 2, 3].sort(() => r() - 0.5), t = k / 8, a = tr.observe(order.map(p => at(base[p] + 50 * Math.sin(t + p), 200 + 20 * Math.cos(2 * t + p))), t);
    assert.deepEqual(a.slots.map(x => order[x.index]), [0, 1, 2, 3], `frame ${k}`); assert.equal(a.stranger, false); assert.equal(tr.knots.length, 0);
  }
});
test('numbers run left to right in the mirrored preview, even if someone is missed in the first look', () => {
  assert.deepEqual(ids(new PeopleTracker(2).observe([at(200), at(900)], 0)), [1, 0]);
  const tr = new PeopleTracker(2); assert.deepEqual(ids(tr.observe([at(200)], 0)), [-1, -1]); assert.deepEqual(ids(tr.observe([at(200), at(900)], 0.2)), [1, 0]);
  const alone = new PeopleTracker(2); for (const t of [0, 0.5, 1]) assert.deepEqual(ids(alone.observe([at(200)], t)), [-1, -1]); assert.deepEqual(ids(alone.observe([at(200)], 1.6)), [0, -1]);
  const slow = new PeopleTracker(2); slow.observe([at(200)], 0); assert.deepEqual(ids(slow.observe([at(200)], 1.6)), [-1, -1], 'a slow device waits for more views'); assert.deepEqual(ids(slow.observe([at(200)], 3.1)), [0, -1], 'but not for ever');
});
test('more heads than agreed is a stranger; one person reported twice is not', () => {
  assert.equal(new PeopleTracker(2).observe([at(200), at(500), at(900)], 0).stranger, true); assert.equal(new PeopleTracker(1).observe([at(500), at(515)], 0).stranger, false); assert.equal(distinct([at(500), at(515), at(700)]), 2);
});
test('a head far from everyone just seen is a stranger, although the count fits', () => { const tr = new PeopleTracker(1); tr.observe([at(300)], 0); assert.equal(tr.observe([at(1000)], 0.1).stranger, true); assert.deepEqual(ids(tr.observe([at(1000)], 0.15)), [-1]); });
test('someone who moves suddenly stays a participant; a leap is picked up again within half a second', () => {
  const tr = new PeopleTracker(1); for (let t = 0; t < 1; t += 0.1) tr.observe([at(300)], t); let a = tr.observe([at(340)], 1.1); assert.equal(a.stranger, false); assert.deepEqual(ids(a), [0]);
  let found = null; for (let t = 1.2; t < 2; t += 0.1) { a = tr.observe([at(450)], t); assert.equal(a.stranger, false); if (a.slots[0].index === 0) found ??= t; } assert.ok(found && found < 1.65, `${found}`);
});
test('a neighbour in my crop is never credited to me', () => {
  const tr = new PeopleTracker(2); tr.observe([at(600), at(500)], 0); const a = tr.observe([at(502)], 0.05, { fill: false, sees: s => s.x > 550 ? 1 : 0 }); assert.deepEqual(ids(a), [-1, 0]);
});
test('one person leaving does not move the others, and coming back in the same clothes is accepted', () => {
  const tr = new PeopleTracker(3), looks = [RED, BLUE, [0, 0, 0.6]], go = (xs, t) => { const a = tr.observe(xs.map(x => at(x)), t); return a; };
  for (let t = 0; t < 2; t += 0.2) { const a = go([900, 500, 100], t); a.slots.forEach((q, i) => tr.see(i, looks[i], t)); }
  for (let t = 2; t < 5; t += 0.2) assert.deepEqual(ids(go([100, 900], t)), [1, -1, 0]);
  const said = []; for (let t = 5; t < 6; t += 0.2) { const a = go([100, 900, 520], t); assert.equal(a.slots[1].index, 2); tr.see(1, BLUE, t); said.push(...tr.review(t)); } assert.deepEqual(said.map(d => [d.slot, d.sure]), [[1, true]]);
});
test('someone else taking an absent person\'s place is noticed by clothing', () => {
  const tr = new PeopleTracker(2), said = []; for (let t = 0; t < 2; t += 0.2) { tr.observe([at(900), at(300)], t); tr.see(0, RED, t); tr.see(1, BLUE, t); } for (let t = 2; t < 5; t += 0.2) tr.observe([at(900)], t);
  for (let t = 5; t < 9; t += 0.2) { tr.observe([at(900), at(320)], t); tr.see(1, [-0.4, -0.3, 0], t); said.push(...tr.review(t)); } assert.deepEqual(said.map(d => [d.slot, d.sure, d.alone]), [[1, false, true]]);
});
/** Two people meet at the same spot, one hidden, then separate. Returns the tracker and its decisions. */
function meet(lookA, lookB, swap) {
  const tr = new PeopleTracker(2), said = []; let last;
  for (let k = 0; k <= 80; k++) {
    const t = k / 10, near = t > 3 && t < 5, d = t <= 3 ? 250 * (1 - t / 3) : near ? 0 : 250 * (t - 5) / 3, s = t >= 5 && swap ? -1 : 1, A = at(640 + s * d, 200, 90), B = at(640 - s * d, 200, 80), a = tr.observe(near || d < 35 ? [A] : [A, B], t); last = a.slots;
    if (d > 110) a.slots.forEach((q, i) => { if (q.index >= 0) tr.see(i, q.index ? lookB : lookA, t); }); said.push(...tr.review(t));
  }
  return { tr, said, a: last.findIndex(q => q.index === 0) };
}
test('after a hidden meeting, clothing gives everyone their own slot back, whether they passed or turned round', () => { for (const swap of [false, true]) { const m = meet(RED, BLUE, swap), slotOfA = m.tr.looks[0][0] === RED ? 0 : 1; assert.equal(m.tr.unsure.size, 0); assert.equal(m.tr.slots[slotOfA].x > 640, !swap, `swap ${swap}`); } });
test('after a hidden meeting in the same clothes, both are reported as unsure', () => { const m = meet(RED, RED, true); assert.deepEqual([...m.tr.unsure].sort(), [0, 1]); assert.ok(m.said.every(d => !d.sure)); });
test('a head missed for one frame does not raise lasting doubt between close neighbours', () => {
  const tr = new PeopleTracker(2); for (let k = 0; k < 60; k++) { const t = k / 10; tr.observe(k % 9 === 5 ? [at(500)] : [at(500), at(572)], t); tr.review(t); } assert.equal(tr.unsure.size, 0); assert.equal(tr.unclear(0, 5.9), null);
});
test('a rough body box keeps a slot alive without replacing a precise face box', () => { const tr = new PeopleTracker(1); tr.observe([at(600, 200, 80)], 0); tr.observe([{ ...at(610, 205, 130), rough: true }], 0.2); assert.equal(tr.slots[0].size, 80); assert.equal(tr.slots[0].t, 0.2); });

test('a swap nobody noticed is caught by clothing, and the doubt reaches back to when the clothes last matched', () => {
  const tr = new PeopleTracker(2), RED = [0.7, -0.1, 0], BLUE = [-0.5, 0.4, 0], found = [];
  // They meet at 4 s and seem to turn back. In truth they passed each other: only the clothes tell.
  for (let k = 0; k < 50; k++) { const t = k / 5, d = 252 * Math.max(0, 1 - Math.abs(t - 4) / 1.4); tr.observe([at(900 - d), at(300 + d)], t).slots.forEach((s, i) => tr.see(i, (s.index === 0) === (t < 4) ? RED : BLUE, t)); found.push(...tr.review(t).map(d => ({ ...d, t }))); }
  assert.deepEqual(found.map(d => [d.slot, d.sure, d.moved]).sort(), [[0, true, true], [1, true, true]]); assert.ok(found.every(d => d.from < 4 && d.from > 3 && d.t < 6), JSON.stringify(found));
  assert.equal(Math.round(tr.slots[0].x), 300, 'each number stays with its person'); assert.equal(tr.unclear(0, 7.8), null);
});
test('people who never came near each other cannot have traded places, whatever their clothes look like', () => { // seated groups were once mixed up by this
  const tr = new PeopleTracker(2), RED = [0.7, -0.1, 0], BLUE = [-0.5, 0.4, 0], found = []; for (let k = 0; k < 60; k++) { const t = k / 5; tr.observe([at(900), at(500)], t); tr.see(0, t < 5 ? RED : BLUE, t); tr.see(1, t < 5 ? BLUE : RED, t); found.push(...tr.review(t)); } assert.deepEqual(found, []);
});
test('a chest covered by a neighbour is not a swap while that neighbour still wears their own clothes', () => {
  const tr = new PeopleTracker(2), RED = [0.7, -0.1, 0], BLUE = [-0.5, 0.4, 0], found = [];
  for (let k = 0; k < 60; k++) { const t = k / 5; tr.observe([at(900), at(300)], t); tr.see(0, RED, t); tr.see(1, t > 4 && t < 9 ? RED : BLUE, t); found.push(...tr.review(t)); } assert.deepEqual(found, []); assert.equal(tr.unsure.size, 0);
});
test('a neighbour walking closer may cover the chest even though they were last seen further away', () => { // recorded on macOS: a bare arm read as clothes
  const tr = new PeopleTracker(2), BLUE = [-0.5, 0.4, 0], ARM = [0.28, -0.04, 0.04]; for (let k = 0; k < 20; k++) { const t = k / 10; tr.observe([at(900), at(300 + 22 * k)], t); if (k < 12) tr.see(0, BLUE, t); }
  const before = tr.looks[0].length; tr.observe([at(900)], 2.4, { sees: () => 0 }); tr.see(0, ARM, 2.4); assert.equal(tr.looks[0].length, before);
});
test('audit: restless simulated groups never mix people up unnoticed or get stopped by mistake', () => {
  for (const [n, most, least] of [[2, 0.002, 0.55], [3, 0.002, 0.22], [4, 0.002, 0.08]]) { const a = audit(PeopleTracker, n); assert.ok(a.wrong <= most, `${n} people: ${(100 * a.wrong).toFixed(2)}% silently wrong`); assert.equal(a.falseStops, 0); assert.ok(a.right >= least, `${n} people: only ${(100 * a.right).toFixed(0)}% usable`); }
});
test('audit: slow phones, five looks a second in total: seated groups are still measured, and nobody is mixed up', () => { // a fixed one-second memory left 47% and 29%
  for (const [n, least] of [[3, 0.7], [4, 0.5]]) { const a = audit(PeopleTracker, n, { seated: 1.5, window: 2, rate: 5, scenes: 25 }); assert.equal(a.wrong, 0); assert.equal(a.falseStops, 0); assert.ok(a.right > least, `${n}: ${a.right}`); }
  const w = audit(PeopleTracker, 2, { window: 2, rate: 5, scenes: 60 }); assert.ok(w.wrong <= 0.005, `walking: ${(100 * w.wrong).toFixed(2)}% silently wrong`);
});
test('being still is never proof: someone who sat still, then crosses behind another, stays in doubt or is right', () => { // traced from a failing scene
  let wrong = 0; for (let seed = 30001; seed <= 30040; seed++) wrong += follow(PeopleTracker, crowd(seed, 2, { alike: 1, window: 2 }), 2).wrong; assert.equal(wrong, 0);
});
test('audit: three people sitting 2.2 face widths apart, arms in the way: nobody is mixed up', () => { const a = audit(PeopleTracker, 3, { seated: 2.2, window: 2, first: 70001, scenes: 40 }); assert.equal(a.wrong, 0); assert.ok(a.right > 0.97, String(a.right)); });
test('audit: a window on one side does not make similar clothes look like proof', () => { // earlier rules mixed up 4-10% of readings here, unnoticed
  for (const [n, alike] of [[2, 0.3], [2, 1], [3, 1]]) { const a = audit(PeopleTracker, n, { window: 2, alike, scenes: 30 }); assert.ok(a.wrong <= 0.002, `${n} people, alike ${alike}: ${(100 * a.wrong).toFixed(2)}% silently wrong`); assert.equal(a.falseStops, 0); }
});
test('audit: people sitting side by side are measured almost all the time', () => { for (const n of [2, 4]) { const a = audit(PeopleTracker, n, { seated: 1.2, scenes: 20 }); assert.equal(a.wrong, 0); assert.ok(a.right > 0.95, `${n}: ${a.right}`); assert.equal(a.falseStops, 0); } });

test('landmarks survive the trip through a crop: same measurements as from the whole frame', () => {
  const W = 1280, H = 720, whole = face({ yaw: 15, pitch: -10, roll: 12, gazeX: 0.15, mouth: 1.2, w: W, h: H, cx: 0.8, cy: 0.4, scale: 9 }), c = cropFor(faceBox(whole, W, H));
  const inCrop = whole.map(p => ({ x: (p.x * W - c.x) / c.side, y: (p.y * H - c.y) / c.side, z: p.z * W / c.side })), a = measureFace(whole, W, H, shapes()).values, b = measureFace(fromCrop(inCrop, c, W, H), W, H, shapes()).values;
  for (const k of Object.keys(a)) assert.ok(Math.abs(a[k] - b[k]) < 1e-6, k); assert.ok(inCrop.every(p => p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1));
});
test('head box from the body covers the face; with the face hidden it is placed above the shoulders', () => {
  const { lm } = body(), b = headBox(lm, 640, 480); assert.ok(b.size > 40 && b.size < 160, b.size); lm[0].visibility = 0.1; const c = headBox(lm, 640, 480); assert.ok(Math.abs(c.x - b.x) < 5 && Math.abs(c.y - b.y) < 0.7 * b.size, JSON.stringify([b, c]));
  lm[11].visibility = 0.1; assert.equal(headBox(lm, 640, 480), null);
});
test('a head counts as inside a crop only when well clear of its edge', () => { const c = cropFor(at(500, 200, 100)); assert.equal(inCrop(at(500, 200, 100), c), true); assert.equal(inCrop(at(570, 200, 100), c), false); });
test('tiles cover the frame in both orientations', () => { for (const [w, h] of [[1280, 720], [720, 1280], [640, 640]]) { const t = tiles(w, h), long = Math.max(w, h); assert.ok(t.every(q => q.x >= 0 && q.y >= 0 && q.x + q.side <= w && q.y + q.side <= h)); assert.equal(Math.max(...t.map(q => Math.max(q.x, q.y) + q.side)), long); } });
test('group laughter lists who moved and keeps unmeasured faces unknown', () => {
  const ev = [{ start: 0, end: 1, peak: 0.4, windows: 1 }], baseline = { mouthOpen: { status: 'ready', centre: 0.05, scale: 0.02 } }, rows = m => [0.1, 0.4, 0.7].map(t => ({ t, mouthOpen: m }));
  const e = corroborateGroup(ev, [{ rows: rows(0.05), baseline }, { rows: rows(0.3), baseline }, { rows: [], baseline }])[0];
  assert.deepEqual(e.people.map(p => p.face), [false, true, null]); assert.equal(e.face, true); assert.equal(e.evidence, 'model + face');
  assert.equal(corroborateGroup(ev, [{ rows: [], baseline }])[0].face, null);
});
