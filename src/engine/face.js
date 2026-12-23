// Face geometry from MediaPipe Face Landmarker output (478 points).
//
// Conventions, from the subject's own point of view (independent of the mirrored preview):
//   yaw   + = head turned toward the subject's left
//   pitch + = chin up
//   roll  + = head tilted toward the subject's left shoulder (same sign as V0.5 headTilt)
//   irisOffset + = iris toward the subject's left;  irisVertical + = up
// Iris position is a position inside the eye opening. It is not gaze direction or eye contact.
import { finite, ramp, deg, sub, dot, cross, norm, unit, clamp } from './math.js';
import { Reading } from './measurement.js';

const EYES = {
  // a = image-left corner, b = image-right corner, so + is the subject's left for both eyes
  right: { a: 33, b: 133, up: 159, low: 145, iris: 468, blink: 'eyeBlinkRight' },
  left: { a: 362, b: 263, up: 386, low: 374, iris: 473, blink: 'eyeBlinkLeft' },
};

/** YXZ Euler angles from basis vectors in a y-up, z-toward-camera frame. */
function anglesFromAxes(X, Y, Z) {
  return { yaw: deg(Math.atan2(Z.x, Z.z)), pitch: deg(Math.asin(clamp(Z.y, -1, 1))), roll: -deg(Math.atan2(X.y, Y.y)) };
}
/** From FaceLandmarker's facialTransformationMatrixes entry: 4x4, column-major, rotation may carry scale. */
export function orientationFromMatrix(m) {
  const d = m?.data ?? m;
  if (!d || d.length < 16 || !Array.prototype.every.call(d, finite)) return null;
  const col = c => unit({ x: d[c * 4], y: d[c * 4 + 1], z: d[c * 4 + 2] });
  const X = col(0), Y = col(1), Z = col(2);
  if (!X || !Y || !Z || Math.abs(dot(X, Y)) > 0.05 || Math.abs(dot(X, Z)) > 0.05 || dot(cross(X, Y), Z) < 0.9) return null;
  return anglesFromAxes(X, Y, Z);
}
/**
 * Orientation relative to the line from the camera to the face: 0 means facing the lens, wherever in the frame.
 * Uses eye corners and cheeks for X, chin to forehead for Y. This is the primary source: the model's own matrix assumes
 * a fixed camera, and read a frontal face as turned 9 degrees near the frame edge (tests/e2e/lab.py).
 */
export function orientationFromLandmarks(P) {
  const flip = v => ({ x: v.x, y: -v.y, z: -v.z });
  const eyes = flip(sub(P(263), P(33))), cheeks = flip(sub(P(454), P(234))), X = unit({ x: eyes.x + cheeks.x, y: eyes.y + cheeks.y, z: eyes.z + cheeks.z }), y0 = flip(sub(P(10), P(152)));
  if (!X) return null;
  const Z = unit(cross(X, y0));
  return Z && anglesFromAxes(X, cross(Z, X), Z);
}

/**
 * `keepRaw` also records values that were withheld for low confidence, for the engine lab only. `clarity` is how far
 * detail stands above camera noise in this picture (vision-core.js), or null when unknown. Brightness itself is
 * deliberately not used: it would lower confidence for people with darker skin.
 */
export function measureFace(landmarks, width, height, blendshapes = [], matrix = null, keepRaw = false, clarity = null) {
  const out = new Reading(keepRaw);
  if (!landmarks?.length) return out.missAll('face', 'no face');
  if (landmarks.length < 478 || !(width > 0) || !(height > 0)) return out.missAll('face', 'incomplete landmarks');
  // z is on roughly the same scale as x, so the x scale converts it to pixels.
  const P = i => ({ x: landmarks[i].x * width, y: landmarks[i].y * height, z: (landmarks[i].z || 0) * width });
  const span = norm(sub(P(33), P(263))); // 3D, so turning the head does not shrink it
  if (!(span >= 12)) return out.missAll('face', 'face too small');

  let inside = 0;
  for (const p of landmarks) if (p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) inside++;
  const base = ramp(span, 6, 34) * ramp(inside / landmarks.length, 0.8, 1);
  const baseWhy = inside / landmarks.length < 0.95 ? 'face partly out of frame' : 'face too small';
  // Grain hides fine detail first on small faces. On dark drawings of 67 px and less the real model halved the iris
  // offset, shrank mouth openings and spread turn and nod by 3-5 degrees, while head tilt stayed within one degree.
  const detail = finite(clarity) ? ramp(clarity * span / 40, 2.8, 4.2) : 1, grain = finite(clarity) ? 0.6 + 0.4 * ramp(clarity, 2, 6) : 1, dim = detail < 0.6;

  const check = orientationFromMatrix(matrix), o = orientationFromLandmarks(P);
  // Two readings of the same landmarks that disagree strongly mean the fit is poor.
  const clash = check && o ? Math.max(Math.abs(check.yaw - o.yaw), Math.abs(check.pitch - o.pitch), Math.abs(check.roll - o.roll)) : null;
  const oq = base * (clash === null ? 0.8 : 1 - 0.8 * ramp(clash, 10, 25));
  const ow = base < 0.35 ? baseWhy : dim ? 'too dark or grainy' : 'head fit unreliable';
  out.set('headTilt', o?.roll, oq * (0.7 + 0.3 * detail), ow).set('headYaw', o?.yaw, oq * (0.5 + 0.5 * detail), ow).set('headPitch', o?.pitch, oq * (0.5 + 0.5 * detail) * grain, ow);
  const turn = o ? Math.max(Math.abs(o.yaw), Math.abs(o.pitch)) : 90;
  const frontal = 1 - ramp(turn, 35, 65), fw = base < 0.35 ? baseWhy : dim && frontal > 0.6 ? 'too dark or grainy' : 'head turned too far';

  const shapes = Object.fromEntries((blendshapes || []).map(s => [s.categoryName, s.score]));
  const eyes = Object.values(EYES).map(e => {
    const a = P(e.a), axis = sub(P(e.b), a), len = norm(axis), projected = Math.hypot(axis.x, axis.y);
    if (!(len > 5)) return null;
    const u = unit(axis), open = norm(sub(P(e.up), P(e.low))) / len, d = sub(P(e.iris), a), along = dot(d, u);
    // Eye-plane vertical: image up, made perpendicular to the corner-to-corner axis.
    const upv = o && unit(sub({ x: 0, y: -1, z: 0 }, { x: u.x * -u.y, y: u.y * -u.y, z: u.z * -u.y }));
    const closed = shapes[e.blink];
    return {
      open, x: along / len - 0.5, y: upv ? dot(d, upv) / len : null,
      sizeQ: ramp(projected, 8, 28), irisQ: ramp(projected, 8, 22), // 15 px eyes gave iris positions as good as 44 px ones; lids are finer
      openQ: ramp(open, 0.08, 0.18) * (finite(closed) ? 1 - ramp(closed, 0.4, 0.7) : 0.9),
    };
  }).filter(Boolean);
  const eyeQ = eyes.length ? Math.max(...eyes.map(e => e.sizeQ)) : 0, ew = base * frontal * detail >= 0.35 ? 'eyes too small' : fw;
  out.set('eyeOpen', eyes.length ? eyes.reduce((s, e) => s + e.open, 0) / eyes.length : null, base * frontal * eyeQ * detail, ew);
  const w = eyes.map(e => e.irisQ * e.openQ), W = w.reduce((s, x) => s + x, 0);
  // A closed lid hides the iris; the model still returns a point, but it is a guess.
  if (!eyes.some(e => e.openQ > 0.2)) out.miss('irisOffset', 'eyes closed').miss('irisVertical', 'eyes closed');
  else if (!(W > 0)) out.miss('irisOffset', 'eyes too small').miss('irisVertical', 'eyes too small');
  else {
    const x = eyes.reduce((s, e, i) => s + e.x * w[i], 0) / W, y = eyes.reduce((s, e, i) => s + e.y * w[i], 0) / W;
    const agree = eyes.length < 2 ? 0.6 : 1 - ramp(Math.abs(eyes[0].x - eyes[1].x), 0.1, 0.35);
    const iq = base * frontal * Math.max(...w) * agree * detail * grain;
    const why = base * frontal < 0.35 ? fw : agree < 0.5 ? 'eyes disagree' : dim ? 'too dark or grainy' : 'eyes too small or narrowed';
    // Outside the corners by a wide margin is a tracking failure, not an iris position.
    out.set('irisOffset', Math.abs(x) <= 0.6 ? x : null, iq, why, 'iris tracking lost').set('irisVertical', Math.abs(y) <= 0.6 ? y : null, iq, why, 'iris tracking lost');
  }

  const mq = base * frontal * detail;
  out.set('mouthOpen', norm(sub(P(13), P(14))) / span, mq, fw).set('mouthWidth', norm(sub(P(61), P(291))) / span, mq, fw);
  const pair = (l, r) => finite(shapes[l]) && finite(shapes[r]) ? (shapes[l] + shapes[r]) / 2 : null;
  out.set('smile', pair('mouthSmileLeft', 'mouthSmileRight'), mq, fw)
    .set('blink', pair('eyeBlinkLeft', 'eyeBlinkRight'), mq * eyeQ, ew)
    .set('jaw', finite(shapes.jawOpen) ? shapes.jawOpen : null, mq, fw);
  return out;
}
