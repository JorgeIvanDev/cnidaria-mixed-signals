import test from 'node:test';
import assert from 'node:assert/strict';
import { circularMedian, median, OneEuro, wrap180 } from '../../src/engine/math.js';
import { Reading, summarise } from '../../src/engine/measurement.js';
import { Calibrator } from '../../src/engine/calibration.js';
import { Scheduler } from '../../src/engine/scheduler.js';
import { checkMarks, compare, corroborate, detectEvents, effectiveThreshold, phaseOf } from '../../src/engine/laughter.js';
import { H as V05 } from '../../src/helpers.js';
import { rng } from './synthetic.mjs';

test('directions near 180 degrees average correctly', () => {
  const a = [178, -179, 179, -178]; assert.ok(Math.abs(wrap180(circularMedian(a) - 180)) < 1); assert.equal(V05.med(a), 0); assert.equal(circularMedian([0, 180]), null); assert.equal(circularMedian([10, 20, 12]), 12);
});
test('One Euro reduces jitter and restarts after a gap', () => {
  const r = rng(2), f = new OneEuro(), raw = [], out = []; for (let i = 0; i < 200; i++) { const x = 10 + (r() - 0.5) * 2; raw.push(x); out.push(f.next(x, i / 15)); }
  const sd = v => Math.sqrt(v.reduce((s, x) => s + (x - 10) ** 2, 0) / v.length); assert.ok(sd(out.slice(20)) < 0.6 * sd(raw.slice(20))); assert.equal(f.next(50, 100), 50);
});
test('a reading holds a value or a reason, never both', () => {
  const r = new Reading().set('smile', 0.4, 0.9).set('jaw', 0.2, 0.1, 'face too small').set('blink', NaN, 1);
  assert.deepEqual(r.values, { smile: 0.4 }); assert.deepEqual(r.why, { jaw: 'face too small', blink: 'not measurable' }); r.miss('smile', 'no face'); assert.deepEqual(r.values, {});
});
test('summary reports coverage and why data is missing', () => {
  const s = summarise([{ t: 0, smile: 0.2, q: { smile: 0.8 } }, { t: 1, why: { smile: 'no face' } }, { t: 2 }]).find(x => x.key === 'smile');
  assert.equal(s.n, 1); assert.equal(s.attempted, 2); assert.equal(s.coverage, 0.5); assert.deepEqual(s.missing, { 'no face': 1 }); assert.equal(s.confidence, 0.8);
});
test('calibration: ready, unstable and insufficient are distinguished', () => {
  const c = new Calibrator(), r = rng(9); for (let i = 0; i < 60; i++) c.add({ t: i / 10, headTilt: 4 + (r() - 0.5), headYaw: i % 2 ? 30 : -30, leftFoot: i % 2 ? 179 : -179 });
  assert.equal(c.result.headTilt.status, 'ready'); assert.ok(Math.abs(c.delta('headTilt', 9) - 5) < 0.3); assert.equal(c.result.headYaw.status, 'unstable'); assert.equal(c.delta('headYaw', 5), null);
  assert.equal(c.result.smile.status, 'insufficient'); assert.ok(Math.abs(c.delta('leftFoot', -170) - 10) < 1.1);
});
test('calibration ignores samples after its window and stays fixed', () => {
  const c = new Calibrator(); for (let i = 0; i < 100; i++) c.add({ t: i / 10, headTilt: i < 50 ? 1 : 40 }); assert.ok(Math.abs(c.result.headTilt.centre - 1) < 1e-9);
});
test('scheduler runs one model per frame, near target when cheap', () => {
  const s = new Scheduler(); let now = 0; for (; now < 10000; now += 1000 / 60) { const k = s.next(now); if (k) s.done(k, now, 8); }
  const { face, pose } = s.stats(); assert.ok(face.runs > 110 && face.runs <= 151, `${face.runs}`); assert.ok(pose.runs > 40 && pose.runs <= 51, `${pose.runs}`);
});
test('scheduler caps load on slow devices and starves neither model', () => {
  const s = new Scheduler(); let now = 0, busy = 0; while (now < 20000) { const k = s.next(now); if (k) { s.done(k, now, 90); busy += 90; now += 90; } now += 16.7; }
  assert.ok(busy / now < 0.65, `duty ${busy / now}`); assert.ok(s.get('face').runs > 50 && s.get('pose').runs > 25);
});
test('one inference error does not disable a model; three in a row do', () => {
  const s = new Scheduler(); assert.equal(s.failed('face', 0), false); s.done('face', 1, 5); assert.equal(s.failed('face', 2), false); assert.equal(s.failed('face', 3), false); assert.equal(s.failed('face', 4), true); assert.equal(s.next(1e6), 'pose');
});
const win = (i, score) => ({ start: i * 0.4875, end: i * 0.4875 + 0.975, score });
test('hysteresis keeps one laugh as one event through a dip', () => {
  const w = [0.01, 0.2, 0.06, 0.3, 0.01, 0.01, 0.01, 0.01, 0.15].map((s, i) => win(i, s)); const e = detectEvents(w, 0.1);
  assert.equal(e.length, 2); assert.equal(e[0].windows, 3); assert.equal(e[0].peak, 0.3); assert.equal(detectEvents([win(0, null), win(1, 0.02)], 0.1).length, 0);
});
test('a cough outvotes a weak laugh score', () => { const w = { ...win(0, 0.05), rival: 0.6 }; assert.equal(detectEvents([w], 0.02).length, 0); assert.equal(detectEvents([{ ...w, rival: 0.08 }], 0.02).length, 1); });
test('calibration refuses a neutral measured while still settling, or from shaky readings', () => {
  const c = new Calibrator(); for (let i = 0; i < 60; i++) c.add({ t: i / 10, headYaw: i * 0.28, headTilt: 3, q: { headTilt: 0.4 } }); assert.equal(c.result.headYaw.status, 'drifting'); assert.equal(c.result.headTilt.status, 'insufficient');
});
test('room-noise threshold only rises, and is bounded', () => {
  assert.equal(effectiveThreshold(0.05, [0, 0, 0]).raised, false); assert.equal(effectiveThreshold(0.05, [0, 0, 0, 0, 0]).value, 0.05);
  assert.ok(Math.abs(effectiveThreshold(0.05, Array(8).fill(0.06)).value - 0.09) < 1e-9); assert.equal(effectiveThreshold(0.05, Array(8).fill(0.9)).value, 0.2);
});
test('face evidence is unknown, not negative, when the face was not measured', () => {
  const e = [{ start: 0, end: 1, peak: 0.3, windows: 1 }], base = { mouthOpen: { status: 'ready', centre: 0.05, scale: 0.02 } }, rows = m => [0.1, 0.3, 0.5, 0.7].map(t => ({ t, mouthOpen: m }));
  const a = corroborate(e, [], base)[0]; assert.equal(a.face, null); assert.equal(a.evidence, 'model only');
  assert.equal(corroborate(e, rows(0.3), base)[0].evidence, 'model + face'); assert.equal(corroborate(e, rows(0.05), base)[0].face, false); assert.equal(corroborate(e, rows(0.3), null)[0].face, null);
});
test('windows across a prompt change belong to no phase', () => { assert.equal(phaseOf(4.5, 5.4), null); assert.equal(phaseOf(4, 5), 'quiet'); assert.equal(compare([{ phase: 'speech', score: null }], 0.1)[1].n, 0); });
test('median ignores invalid values', () => { assert.equal(median([1, NaN, 3, null]), 2); assert.equal(median([]), null); });

test('self-marked laughs are compared with detected ones, allowing for a late tap', () => {
  const events = [{ start: 10, end: 11.5 }, { start: 20, end: 21 }, { start: 40, end: 41 }];
  assert.deepEqual(checkMarks(events, [{ t: 12.8 }, { t: 20.2 }, { t: 30 }]), { marked: 3, found: 2, unmarked: 1 });
  assert.deepEqual(checkMarks(events, []), { marked: 0, found: 0, unmarked: 3 }); assert.deepEqual(checkMarks([], [{ t: 5 }]), { marked: 1, found: 0, unmarked: 0 });
});
