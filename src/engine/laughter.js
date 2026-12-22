// Turns per-window model scores into candidate laughter events with explicit supporting evidence.
// Nothing here "confirms" laughter: thresholds are exploratory and have no labelled validation behind them.
import { finite, quantile } from './math.js';

/** Raise the threshold above what this room scores while quiet. Never lowers it, and caps the raise at 4x. */
export function effectiveThreshold(user, quietScores = []) {
  const v = quietScores.filter(finite);
  if (v.length < 4) return { value: user, raised: false, quietWindows: v.length };
  const value = Math.min(Math.max(user, 1.5 * quantile(v, 0.95)), 4 * user);
  return { value, raised: value > user, quietWindows: v.length };
}

/** Hysteresis grouping: start at `on`, continue while above `off`, bridge short gaps. */
export function detectEvents(windows, on, { offRatio = 0.5, gap = 0.5 } = {}) {
  const off = on * offRatio, out = [];
  let cur = null;
  for (const w of windows) {
    if (!finite(w.score)) continue;
    if (cur && w.start - cur.end > gap) cur = null;
    if (w.score >= on && !cur) { cur = { start: w.start, end: w.end, peak: w.score, windows: 1, rhythm: 0 }; out.push(cur); }
    else if (cur && w.score >= off) { cur.end = Math.max(cur.end, w.end); cur.peak = Math.max(cur.peak, w.score); cur.windows++; }
    else continue;
    cur.rhythm = Math.max(cur.rhythm, w.rhythm?.strength || 0);
  }
  return out;
}

/**
 * Adds face evidence to each event. `face` is null when the face was not measured: absence of
 * evidence is reported as such, not as evidence against.
 */
export function corroborate(events, rows, baseline) {
  return events.map(e => {
    const during = rows.filter(r => r.t >= e.start && r.t <= e.end);
    const moved = key => {
      const b = baseline?.[key]; if (b?.status !== 'ready') return null;
      const v = during.map(r => r[key]).filter(finite); if (v.length < 3) return null;
      return v.filter(x => (x - b.centre) / b.scale > 3).length / v.length;
    };
    const mouth = moved('mouthOpen'), smile = moved('smile'), known = [mouth, smile].filter(x => x !== null);
    const face = known.length ? Math.max(...known) >= 0.4 : null, rhythmic = e.rhythm >= 0.4;
    const support = (face ? 1 : 0) + (rhythmic ? 1 : 0);
    return { ...e, mouth, smile, face, rhythmic, evidence: support === 2 ? 'model + face + rhythm' : face ? 'model + face' : rhythmic ? 'model + rhythm' : 'model only' };
  });
}

export const PHASES = ['quiet', 'speech', 'laughter', 'quiet_end'];
export const phaseAt = t => t < 0 ? null : t < 5 ? 'quiet' : t < 15 ? 'speech' : t < 25 ? 'laughter' : t < 30 ? 'quiet_end' : null;
/** Phase of a window, or null if it straddles a prompt change. */
export const phaseOf = (start, end) => phaseAt(start) === phaseAt(end - 1e-4) ? phaseAt(start) : null;

/** Windows overlap by half, so `n` is not a count of independent observations. */
export function compare(windows, threshold) {
  return PHASES.map(phase => {
    const a = windows.filter(w => w.phase === phase && finite(w.score));
    return { phase, n: a.length, hits: a.filter(w => w.score >= threshold).length, peak: a.length ? Math.max(...a.map(w => w.score)) : null };
  });
}

/**
 * One microphone hears everyone, so an event belongs to the group. Each person's own face movement is
 * listed next to it; that shows who was moving, not who made the sound.
 */
export function corroborateGroup(events, people) {
  const each = people.map(p => corroborate(events, p.rows, p.baseline));
  return events.map((e, i) => {
    const list = each.map((x, k) => ({ person: k + 1, mouth: x[i].mouth, smile: x[i].smile, face: x[i].face })), known = list.filter(p => p.face !== null);
    const face = known.length ? known.some(p => p.face) : null, rhythmic = e.rhythm >= 0.4;
    return { ...e, face, rhythmic, people: list, evidence: ['model', face && 'face', rhythmic && 'rhythm'].filter(Boolean).join(' + ').replace(/^model$/, 'model only') };
  });
}
