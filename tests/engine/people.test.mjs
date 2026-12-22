import test from 'node:test';
import assert from 'node:assert/strict';
import { PeopleTracker, matchBodies } from '../../src/engine/people.js';
import { corroborateGroup } from '../../src/engine/laughter.js';
import { body, face, rng } from './synthetic.mjs';
const at = (cx, cy = 0.4, scale = 6) => face({ cx, cy, scale }), shift = (b, dx) => b.lm.map(p => ({ ...p, x: p.x + dx }));

test('four moving people keep their slots although detections arrive in random order', () => {
  const tr = new PeopleTracker(4), r = rng(11), base = [0.85, 0.62, 0.38, 0.15];
  for (let k = 0; k < 300; k++) {
    const order = [0, 1, 2, 3].sort(() => r() - 0.5), t = k / 8, faces = order.map(p => at(base[p] + 0.04 * Math.sin(t + p), 0.4 + 0.03 * Math.cos(2 * t + p)));
    const a = tr.assign(faces, t); assert.deepEqual(a.map(x => order[x.face]), [0, 1, 2, 3], `frame ${k}`); assert.ok(a.every(x => !x.unclear && !x.restart));
  }
});
test('slots start left to right as seen in the mirrored preview', () => {
  assert.deepEqual(new PeopleTracker(2).assign([at(0.2), at(0.8)], 0).map(x => x.face), [1, 0]);
});
test('overlapping people are flagged as unclear', () => {
  const tr = new PeopleTracker(2); let flagged = false;
  for (let k = 0; k <= 40; k++) { const d = 0.2 * (1 - k / 20), a = tr.assign([at(0.5 + d), at(0.5 - d)], k / 10); flagged ||= a[0].unclear && a[1].unclear; if (k < 10) assert.ok(!a[0].unclear); }
  assert.ok(flagged);
});
test('one person leaving does not move the others; returning is unambiguous when one slot is open', () => {
  const tr = new PeopleTracker(3), P = [0.8, 0.5, 0.2]; tr.assign(P.map(x => at(x)), 0);
  let a; for (let t = 0.1; t < 3; t += 0.1) { a = tr.assign([at(0.2), at(0.8)], t); assert.deepEqual(a.map(x => x.face), [1, -1, 0]); }
  a = tr.assign([at(0.2), at(0.8), at(0.45)], 3); assert.equal(a[1].face, 2); assert.equal(a[1].restart, false);
});
test('returning when several slots are open restarts the baseline', () => {
  const tr = new PeopleTracker(2); tr.assign([at(0.8), at(0.2)], 0); assert.equal(tr.assign([at(0.75)], 5)[0].restart, true);
});
test('more faces than participants are never given a slot', () => {
  const a = new PeopleTracker(2).assign([at(0.2), at(0.5), at(0.8)], 0); assert.equal(a.length, 2); assert.equal(new Set(a.map(x => x.face)).size, 2);
});
test('bodies go to the face they belong to, and strangers get none', () => {
  const f = [at(0.8, 0.28), at(0.2, 0.28)], b = body();
  assert.deepEqual(matchBodies(f, [shift(b, -0.3), shift(b, 0.3)]), [1, 0]); assert.deepEqual(matchBodies(f, [b.lm]), [-1, -1]); assert.deepEqual(matchBodies([null, f[1]], [shift(b, -0.3)]), [-1, 0]);
});
test('group laughter lists who moved and keeps unmeasured faces unknown', () => {
  const ev = [{ start: 0, end: 1, peak: 0.4, windows: 1, rhythm: 0 }], baseline = { mouthOpen: { status: 'ready', centre: 0.05, scale: 0.02 } }, rows = m => [0.1, 0.4, 0.7].map(t => ({ t, mouthOpen: m }));
  const e = corroborateGroup(ev, [{ rows: rows(0.05), baseline }, { rows: rows(0.3), baseline }, { rows: [], baseline }])[0];
  assert.deepEqual(e.people.map(p => p.face), [false, true, null]); assert.equal(e.face, true); assert.equal(e.evidence, 'model + face');
  assert.equal(corroborateGroup(ev, [{ rows: [], baseline }])[0].face, null);
});
