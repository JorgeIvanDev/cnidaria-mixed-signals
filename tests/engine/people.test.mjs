import test from 'node:test';
import assert from 'node:assert/strict';
import { PeopleTracker } from '../../src/engine/people.js';
import { cropFor, faceBox, fromCrop, headBox, tiles } from '../../src/engine/roi.js';
import { measureFace } from '../../src/engine/face.js';
import { corroborateGroup } from '../../src/engine/laughter.js';
import { body, face, rng, shapes } from './synthetic.mjs';
const at = (x, y = 200, size = 80) => ({ x, y, size }), ids = a => a.slots.map(s => s.index);

test('four moving people keep their slots although detections arrive in random order', () => {
  const tr = new PeopleTracker(4), r = rng(11), base = [1090, 790, 490, 190];
  for (let k = 0; k < 300; k++) {
    const order = [0, 1, 2, 3].sort(() => r() - 0.5), t = k / 8, a = tr.assign(order.map(p => at(base[p] + 50 * Math.sin(t + p), 200 + 20 * Math.cos(2 * t + p))), t);
    assert.deepEqual(a.slots.map(x => order[x.index]), [0, 1, 2, 3], `frame ${k}`); assert.equal(a.unplaced, 0); assert.ok(a.slots.every(x => !x.restart));
  }
});
test('slots start left to right as seen in the mirrored preview', () => { assert.deepEqual(ids(new PeopleTracker(2).assign([at(200), at(900)], 0)), [1, 0]); });
test('heads beyond the agreed number are reported, never given a slot', () => { const a = new PeopleTracker(2).assign([at(200), at(500), at(900)], 0); assert.equal(a.unplaced, 1); assert.equal(new Set(ids(a)).size, 2); });
test('one person leaving does not move the others', () => {
  const tr = new PeopleTracker(3); tr.assign([at(900), at(500), at(100)], 0); let a; for (let t = 0.1; t < 3; t += 0.1) { a = tr.assign([at(100), at(900)], t); assert.deepEqual(ids(a), [1, -1, 0]); }
  a = tr.assign([at(100), at(900), at(520)], 3); assert.equal(a.slots[1].index, 2); assert.equal(a.slots[1].restart, false);
});
test('returning when several places are open restarts the baseline', () => { const tr = new PeopleTracker(2); tr.assign([at(900), at(200)], 0); assert.equal(tr.assign([at(850)], 5).slots[0].restart, true); });
test('a neighbour inside my crop is never credited to me', () => {
  const tr = new PeopleTracker(2); tr.assign([at(600), at(500)], 0);
  assert.deepEqual(tr.claim(0, [at(502)], 0.1), { index: -1, strangers: 0 }); assert.equal(tr.claim(0, [at(502), at(603)], 0.1).index, 1);
});
test('an unknown face in a crop counts as a stranger', () => { const tr = new PeopleTracker(1); tr.assign([at(600)], 0); assert.deepEqual(tr.claim(0, [at(604), at(730)], 0.1), { index: 0, strangers: 1 }); });
test('crossing people are held as overlapping, then released as possibly swapped', () => {
  const tr = new PeopleTracker(2); let during = 0, after = [];
  for (let k = 0; k <= 40; k++) { const d = 200 * (1 - k / 20); tr.assign([at(640 + d), at(640 - d)], k / 10); if (tr.overlapping(k / 10).size) during++; after.push(...tr.untangled(k / 10)); if (k < 10) assert.equal(during, 0); }
  assert.ok(during > 2); assert.deepEqual(after.sort(), [0, 1]);
});
test('a rough body box keeps a slot alive without replacing a precise face box', () => { const tr = new PeopleTracker(1); tr.assign([at(600, 200, 80)], 0); tr.assign([{ ...at(610, 205, 130), rough: true }], 0.2); assert.equal(tr.slots[0].size, 80); assert.equal(tr.slots[0].t, 0.2); });

test('landmarks survive the trip through a crop: same measurements as from the whole frame', () => {
  const W = 1280, H = 720, whole = face({ yaw: 15, pitch: -10, roll: 12, gazeX: 0.15, mouth: 1.2, w: W, h: H, cx: 0.8, cy: 0.4, scale: 9 }), c = cropFor(faceBox(whole, W, H));
  const inCrop = whole.map(p => ({ x: (p.x * W - c.x) / c.side, y: (p.y * H - c.y) / c.side, z: p.z * W / c.side })), a = measureFace(whole, W, H, shapes()).values, b = measureFace(fromCrop(inCrop, c, W, H), W, H, shapes()).values;
  for (const k of Object.keys(a)) assert.ok(Math.abs(a[k] - b[k]) < 1e-6, k); assert.ok(inCrop.every(p => p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1));
});
test('head box from the body covers the face, and needs a visible nose', () => { const { lm } = body(), b = headBox(lm, 640, 480); assert.ok(b.size > 40 && b.size < 160, b.size); lm[0].visibility = 0.1; assert.equal(headBox(lm, 640, 480), null); });
test('tiles cover the frame in both orientations', () => { for (const [w, h] of [[1280, 720], [720, 1280], [640, 640]]) { const t = tiles(w, h), long = Math.max(w, h); assert.ok(t.every(q => q.x >= 0 && q.y >= 0 && q.x + q.side <= w && q.y + q.side <= h)); assert.equal(Math.max(...t.map(q => Math.max(q.x, q.y) + q.side)), long); } });
test('group laughter lists who moved and keeps unmeasured faces unknown', () => {
  const ev = [{ start: 0, end: 1, peak: 0.4, windows: 1 }], baseline = { mouthOpen: { status: 'ready', centre: 0.05, scale: 0.02 } }, rows = m => [0.1, 0.4, 0.7].map(t => ({ t, mouthOpen: m }));
  const e = corroborateGroup(ev, [{ rows: rows(0.05), baseline }, { rows: rows(0.3), baseline }, { rows: [], baseline }])[0];
  assert.deepEqual(e.people.map(p => p.face), [false, true, null]); assert.equal(e.face, true); assert.equal(e.evidence, 'model + face');
  assert.equal(corroborateGroup(ev, [{ rows: [], baseline }])[0].face, null);
});
