import test from 'node:test';
import assert from 'node:assert/strict';
import { measureFace, orientationFromMatrix } from '../../src/engine/face.js';
import { H as V05 } from '../../src/helpers.js';
import { face, matrix, shapes } from './synthetic.mjs';
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} got ${a}, expected ${b} ±${tol}`);
const POSES = []; for (const y of [-30, 0, 30]) for (const p of [-20, 0, 20]) for (const r of [-25, 0, 25]) POSES.push([y, p, r]);

test('orientation recovered from the transformation matrix, with scale', () => {
  for (const [y, p, r] of POSES) { const o = orientationFromMatrix(matrix(y, p, r, 1.3)); near(o.yaw, y, 1e-3); near(o.pitch, p, 1e-3); near(o.roll, r, 1e-3); }
});
test('landmark fallback agrees when no matrix is supplied', () => {
  for (const [y, p, r] of POSES) { const v = measureFace(face({ yaw: y, pitch: p, roll: r }), 640, 480, shapes()).values; near(v.headYaw, y, 0.5); near(v.headPitch, p, 0.5); near(v.headTilt, r, 0.5); }
});
test('invalid matrices are rejected, then the fallback is used', () => {
  assert.equal(orientationFromMatrix({ data: new Float32Array(16) }), null);
  assert.equal(orientationFromMatrix({ data: new Float32Array(16).fill(NaN) }), null);
  assert.equal(orientationFromMatrix(null), null);
  near(measureFace(face({ yaw: 10 }), 640, 480, shapes(), { data: new Float32Array(16) }).values.headYaw, 10, 0.5);
});
test('roll sign matches V0.5, whose tilt is exaggerated when the head is also turned', () => {
  near(V05.face(face({ roll: 12 }), 640, 480).headTilt, 12, 0.1);
  const f = face({ yaw: 35, roll: 25 });
  assert.ok(V05.face(f, 640, 480).headTilt > 29);
  near(measureFace(f, 640, 480, shapes()).values.headTilt, 25, 0.5);
});
test('mouth ratios do not change when the head turns (V0.5 inflates them)', () => {
  const at = yaw => face({ yaw, mouth: 1.5 }), a = measureFace(at(0), 640, 480, shapes()).values, b = measureFace(at(35), 640, 480, shapes()).values;
  near(b.mouthOpen / a.mouthOpen, 1, 0.01);
  assert.ok(V05.face(at(35), 640, 480).mouthOpen / V05.face(at(0), 640, 480).mouthOpen > 1.15);
});
test('iris offset does not drift with head turn (V0.5 reports a false shift)', () => {
  const f = face({ yaw: 30 });
  assert.ok(Math.abs(V05.face(f, 640, 480).irisOffset) > 0.15);
  near(measureFace(f, 640, 480, shapes()).values.irisOffset, 0, 0.01);
});
test('iris offsets track known positions and signs', () => {
  for (const x of [-0.2, 0, 0.2]) for (const y of [-0.1, 0, 0.1]) { const v = measureFace(face({ gazeX: x, gazeY: y }), 640, 480, shapes()).values; near(v.irisOffset, x, 0.01); near(v.irisVertical, y, 0.01); }
});
test('closed eyes give missing iris data with a reason, not a number', () => {
  const r = measureFace(face({ lid: 0.05 }), 640, 480, shapes({ eyeBlinkLeft: 0.9, eyeBlinkRight: 0.9 }));
  assert.equal(r.values.irisOffset, undefined); assert.equal(r.why.irisOffset, 'eyes closed'); assert.ok(r.values.blink > 0.8);
  assert.ok(Number.isFinite(V05.face(face({ lid: 0.05 }), 640, 480).irisOffset), 'V0.5 reports a value here');
});
test('disagreeing eyes withhold the iris value', () => {
  const f = face(); f[473] = { ...f[473], x: f[473].x + 0.03 };
  const r = measureFace(f, 640, 480, shapes()); assert.equal(r.values.irisOffset, undefined); assert.equal(r.why.irisOffset, 'eyes disagree');
});
test('confidence falls with turn, distance and cropping', () => {
  const q = o => measureFace(face(o), 640, 480, shapes()).q;
  assert.ok(q({}).mouthOpen > 0.9); assert.ok(q({ yaw: 48 }).mouthOpen < 0.7);
  assert.equal(measureFace(face({ yaw: 62 }), 640, 480, shapes()).why.mouthOpen, 'head turned too far');
  assert.equal(measureFace(face({ scale: 1.3 }), 640, 480, shapes()).why.headTilt, 'face too small');
  assert.equal(measureFace(face({ cx: 0 }), 640, 480, shapes()).why.headTilt, 'face partly out of frame');
});
test('eyes of 15 px are measured with moderate confidence, 11 px are not', () => {
  const at = eye => measureFace(face({ scale: eye / 2.6, gazeX: 0.1 }), 640, 480, shapes()); near(at(15).values.irisOffset, 0.1, 0.01); assert.ok(at(15).q.irisOffset > 0.4 && at(15).q.irisOffset < 0.6, at(15).q.irisOffset);
  assert.equal(at(11).values.irisOffset, undefined); assert.equal(at(11).why.irisOffset, 'eyes too small or narrowed');
});
test('grainy pictures: fine detail of small faces is withheld with a reason, head tilt is kept', () => {
  const at = (scale, clarity) => measureFace(face({ scale, roll: 12, gazeX: 0.1 }), 640, 480, shapes(), null, false, clarity), far = at(5.8, 2.6), fine = at(5.8, 12), near5 = at(14, 3.2);
  for (const k of ['mouthOpen', 'smile', 'jaw', 'irisOffset', 'eyeOpen']) { assert.equal(far.values[k], undefined, k); assert.ok(['too dark or grainy', 'eyes too small'].includes(far.why[k]), k + ': ' + far.why[k]); }
  near(far.values.headTilt, 12, 0.5); assert.ok(far.q.headTilt > 0.6 && far.q.headTilt < fine.q.headTilt); assert.equal(far.why.headPitch, 'too dark or grainy', 'nod is the angle that grain shifts most');
  assert.deepEqual(fine.q, at(5.8, null).q, 'a clear picture changes nothing'); assert.ok(near5.q.mouthOpen > 0.95 && near5.q.irisOffset > 0.5 && near5.q.irisOffset < 0.8, 'a large face survives grain');
});
test('missing face or blendshapes are explained per metric', () => {
  assert.equal(measureFace(null, 640, 480).why.smile, 'no face');
  const r = measureFace(face(), 640, 480, []); assert.equal(r.values.smile, undefined); assert.equal(r.why.smile, 'not measurable'); assert.ok(Number.isFinite(r.values.mouthOpen));
});
