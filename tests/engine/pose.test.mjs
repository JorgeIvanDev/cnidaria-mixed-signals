import test from 'node:test';
import assert from 'node:assert/strict';
import { measurePose, samePerson, PersonGuard } from '../../src/engine/pose.js';
import { body, face } from './synthetic.mjs';
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `got ${a}, expected ${b} ±${tol}`);

test('level frontal body', () => {
  const { lm, world } = body(), v = measurePose(lm, 640, 480, world).values;
  near(v.shoulderTilt, 0, 0.1); near(v.torsoTilt, 0, 0.1); near(v.shoulderYaw, 0, 0.1); near(v.leftElbow, 170.9, 0.2); near(v.rightElbow, 99.1, 0.2);
});
test('shoulder yaw sign and size: positive toward the subject\'s left', () => {
  for (const yaw of [-30, 20]) { const { lm, world } = body({ yaw }); near(measurePose(lm, 640, 480, world).values.shoulderYaw, yaw, 0.1); }
});
test('hand/head ratio is stable when the torso turns', () => {
  const at = yaw => { const { lm, world } = body({ yaw }); return measurePose(lm, 640, 480, world).values.handHead; };
  near(at(35), at(0), 0.01);
});
test('shoulder tilt sign: image-right shoulder lower is positive', () => {
  const { lm, world } = body(); lm[11] = { ...lm[11], y: lm[11].y + 0.03 };
  assert.ok(measurePose(lm, 640, 480, world).values.shoulderTilt > 0);
});
test('joints outside the frame or with low visibility are missing, not guessed', () => {
  const { lm, world } = body(); lm[29] = { ...lm[29], y: 1.2 }; lm[13] = { ...lm[13], visibility: 0.3 };
  const r = measurePose(lm, 640, 480, world);
  assert.equal(r.values.leftFoot, undefined); assert.equal(r.why.leftFoot, 'joints not visible'); assert.equal(r.values.leftElbow, undefined);
  assert.ok(Number.isFinite(r.values.rightFoot));
});
test('no 3D output: 3D metrics are unavailable, 2D ones survive', () => {
  const r = measurePose(body().lm, 640, 480, null); assert.equal(r.why.shoulderYaw, 'no 3D estimate'); assert.ok(Number.isFinite(r.values.shoulderTilt)); assert.ok(Number.isFinite(r.values.handHead));
});
test('face and body of different people are flagged', () => {
  const { lm } = body(); assert.equal(samePerson(face({ cy: 0.3 }), lm), true); assert.equal(samePerson(face({ cx: 0.15, cy: 0.3, scale: 6 }), lm), false); assert.equal(samePerson(null, lm), null);
});
test('guard withholds at once, stops on repeats, forgives a single ghost frame', () => {
  const g = new PersonGuard(); assert.equal(g.check(true, 0), 'withhold'); assert.equal(g.check(false, 0.1), 'ok'); assert.equal(g.check(true, 3), 'withhold'); assert.equal(g.check(true, 3.1), 'withhold'); assert.equal(g.check(true, 3.2), 'stop');
});
