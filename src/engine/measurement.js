// Every metric is either a value with a confidence, or missing with a reason. Never a stand-in number.
import { finite, median, mad, circularMedian, clamp } from './math.js';

/** Below this a value is withheld. Engineering default; not derived from labelled data. */
export const MIN_CONFIDENCE = 0.35;

export const METRICS = [
  { key: 'db', name: 'Sound level', unit: 'dBFS', digits: 0, source: 'audio' },
  { key: 'pitch', name: 'Pitch estimate', unit: 'Hz', digits: 0, source: 'audio' },
  { key: 'headTilt', name: 'Head tilt (roll)', unit: '°', digits: 0, source: 'face', floor: 1 },
  { key: 'headYaw', name: 'Head turn (yaw)', unit: '°', digits: 0, source: 'face', floor: 1.5 },
  { key: 'headPitch', name: 'Head nod (pitch)', unit: '°', digits: 0, source: 'face', floor: 1.5 },
  { key: 'irisOffset', name: 'Iris offset, horizontal', unit: 'ratio', digits: 2, source: 'face', floor: 0.015 },
  { key: 'irisVertical', name: 'Iris offset, vertical', unit: 'ratio', digits: 2, source: 'face', floor: 0.015 },
  { key: 'eyeOpen', name: 'Eye opening', unit: 'ratio', digits: 2, source: 'face', floor: 0.02 },
  { key: 'mouthOpen', name: 'Mouth opening', unit: 'ratio', digits: 2, source: 'face', floor: 0.015 },
  { key: 'mouthWidth', name: 'Mouth width', unit: 'ratio', digits: 2, source: 'face', floor: 0.015 },
  { key: 'smile', name: 'Mouth corner movement', unit: 'coefficient', digits: 2, source: 'face', floor: 0.04 },
  { key: 'blink', name: 'Eyelid closure', unit: 'coefficient', digits: 2, source: 'face', floor: 0.04 },
  { key: 'jaw', name: 'Jaw opening', unit: 'coefficient', digits: 2, source: 'face', floor: 0.03 },
  { key: 'shoulderTilt', name: 'Shoulder tilt', unit: '°', digits: 0, source: 'pose', floor: 1 },
  { key: 'shoulderYaw', name: 'Shoulder turn (3D est.)', unit: '°', digits: 0, source: 'pose', floor: 4 },
  { key: 'torsoTilt', name: 'Torso lean', unit: '°', digits: 0, source: 'pose', floor: 1 },
  { key: 'leftElbow', name: 'Left elbow angle (3D est.)', unit: '°', digits: 0, source: 'pose', floor: 5 },
  { key: 'rightElbow', name: 'Right elbow angle (3D est.)', unit: '°', digits: 0, source: 'pose', floor: 5 },
  { key: 'leftFoot', name: 'Left foot projection', unit: '°', digits: 0, source: 'pose', circular: true, floor: 3 },
  { key: 'rightFoot', name: 'Right foot projection', unit: '°', digits: 0, source: 'pose', circular: true, floor: 3 },
  { key: 'handHead', name: 'Hand/head distance', unit: 'shoulder widths', digits: 2, source: 'pose', floor: 0.05 },
];

/** Collects metrics for one inference: `values`, `q` (confidence) and `why` (reason when missing). */
export class Reading {
  constructor(keepRaw = false) { this.values = {}; this.q = {}; this.why = {}; if (keepRaw) this.raw = {}; }
  /** `reason` explains low confidence; `absent` explains a value that could not be computed at all. */
  set(key, value, confidence, reason = 'low confidence', absent = 'not measurable') {
    const c = clamp(finite(confidence) ? confidence : 0, 0, 1); if (this.raw && finite(value)) this.raw[key] = value;
    if (c < MIN_CONFIDENCE) return this.miss(key, reason);
    if (!finite(value)) return this.miss(key, absent);
    delete this.why[key];
    this.values[key] = value; this.q[key] = Math.round(c * 100) / 100;
    return this;
  }
  miss(key, reason) { delete this.values[key]; delete this.q[key]; this.why[key] = reason; return this; }
  missAll(source, reason) { for (const m of METRICS) if (m.source === source) this.miss(m.key, reason); return this; }
  /** Merge into a flat V0.5-style row. */
  into(row) {
    Object.assign(row, this.values);
    row.q = { ...row.q, ...this.q }; row.why = { ...row.why, ...this.why };
    return row;
  }
}

/** Per-metric session summary. `coverage` is measured samples over attempted samples. */
export function summarise(rows) {
  return METRICS.map(m => {
    const got = rows.filter(r => finite(r[m.key])), tried = got.length + rows.filter(r => r.why?.[m.key]).length;
    const v = got.map(r => r[m.key]), centre = m.circular ? circularMedian(v) : median(v);
    const reasons = {};
    for (const r of rows) { const w = r.why?.[m.key]; if (w) reasons[w] = (reasons[w] || 0) + 1; }
    return {
      key: m.key, name: m.name, unit: m.unit, n: v.length, attempted: tried,
      coverage: tried ? v.length / tried : null, median: centre,
      spread: m.circular || centre === null ? null : 1.4826 * mad(v, centre),
      confidence: median(got.map(r => r.q?.[m.key])), missing: reasons,
    };
  });
}
