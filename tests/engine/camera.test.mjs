import test from 'node:test';
import assert from 'node:assert/strict';
import { CameraWatch, differs } from '../../src/engine/camera.js';

/** Plays a scan: `shows(t)` says whether a picture arrives at t. */
function play(watch, shows, end, act = () => {}) {
  const used = [], tried = [];
  for (let t = 0; t < end; t = Math.round((t + 0.02) * 100) / 100) { if (shows(t) && watch.frame(t)) used.push(t); const r = watch.check(t); if (r) { tried.push([t, r]); act(r, t); } }
  return { used, tried };
}

test('a steady camera, even at 5 pictures per second, is never called frozen', () => {
  for (const every of [0.02, 0.04, 0.2]) { const w = new CameraWatch(), r = play(w, t => Math.round(t * 50) % Math.round(every * 50) === 0, 30); assert.deepEqual(r.tried, []); assert.equal(w.total(30), 0); }
});

test('a freeze is noticed, restarts are tried with pauses, and the lost time is counted', () => {
  const w = new CameraWatch(), r = play(w, t => t < 5 || t > 12, 20);
  assert.deepEqual(r.tried.map(x => x[1]), [1, 2, 3]); assert.ok(r.tried[0][0] < 6.6 && r.tried[1][0] - r.tried[0][0] >= 2);
  assert.equal(w.freezes, 1); assert.ok(Math.abs(w.total(20) - 7) < 0.1, String(w.total(20))); assert.ok(!w.frozen);
});

test('an old picture shown again after a freeze is not measured', () => {
  let again = null; const w = new CameraWatch(), r = play(w, t => t < 5 || t === again || t > 12, 20, (attempt, t) => { if (attempt === 1) again = Math.round((t + 0.1) * 100) / 100; });
  assert.ok(again > 5); assert.ok(!r.used.some(t => t > 5 && t <= 12.02), 'the repeated picture was used'); assert.ok(r.used.some(t => t > 12.1));
  assert.equal(w.freezes, 1, 'one freeze, not two');
});

test('a camera that never starts is reported from the beginning', () => { const w = new CameraWatch(); play(w, () => false, 10); assert.ok(w.frozen); assert.ok(w.total(10) > 9.9); });

test('time taken by a phone call is not also counted as a freeze', () => {
  const w = new CameraWatch(); play(w, () => true, 5); for (let t = 5; t < 15; t += 0.02) { w.hold(t); assert.equal(w.check(t), null); } assert.equal(w.total(15), 0); assert.equal(w.check(15.5), null); assert.equal(w.check(17), 1);
});

test('a restart is not attempted at the moment pictures come back', () => {
  const w = new CameraWatch(); play(w, t => t < 5, 8.98); w.frame(8.99); for (let t = 9; t < 9.9; t += 0.02) assert.equal(w.check(t), null); assert.ok(w.frozen); assert.ok(w.check(10.6) > 1);
});

test('a restart that stalls after its first picture is retried within about a second', () => { // WebKit on Linux does this, sometimes three times in a row
  let next = null; const w = new CameraWatch(), r = play(w, t => t < 5 || t === next || t > 11, 14, (attempt, t) => { next = Math.round((t + 0.2) * 100) / 100; });
  const gaps = r.tried.slice(1).map((x, i) => x[0] - r.tried[i][0]); assert.ok(gaps.length >= 3 && gaps.every(g => g > 1.1 && g < 1.4), JSON.stringify(r.tried)); assert.ok(!r.used.some(t => t > 5 && t < 11)); assert.ok(r.used.some(t => t > 11));
});

test('after the last attempt the person can be told', () => { const w = new CameraWatch(), r = play(w, t => t < 2, 30); assert.equal(r.tried.length, 8); assert.ok(w.lostForGood); w.frame(30); w.frame(30.03); assert.ok(!w.lostForGood && !w.frozen); });

test('pixel samples tell new pictures from repeated ones', () => {
  const a = new Uint8ClampedArray(64 * 36 * 4).fill(90), b = a.slice(); assert.equal(differs(a, b), false); b[5000] = 91; assert.equal(differs(a, b), true); assert.equal(differs(null, a), true);
});
