// Turns per-window model scores into candidate laughter events with explicit supporting evidence.
// Nothing here "confirms" laughter. The rule was chosen on public labelled clips (tests/e2e/bench.py), which are
// louder and cleaner than a phone across a room.
import { finite, quantile } from './math.js';

/** Default score threshold. V0.5's 0.05 missed 44% of labelled laughter windows; read speech scores about 0. */
export const DEFAULT_THRESHOLD = 0.02;
/** A cough, sneeze or cry that scores more than twice the laughter score wins. */
export const outvoted = w => finite(w.rival) && w.score <= 0.5 * w.rival;

/** Raise the threshold above what this room scores while quiet. Never lowers it, and caps the raise at 4x. */
export function effectiveThreshold(user, quietScores = []) {
  const v = quietScores.filter(finite);
  if (v.length < 4) return { value: user, raised: false, quietWindows: v.length };
  const value = Math.min(Math.max(user, 1.5 * quantile(v, 0.95)), 4 * user);
  return { value, raised: value > user, quietWindows: v.length };
}
export const isHit = (w, threshold) => finite(w.score) && w.score >= threshold && !outvoted(w);

/** Hysteresis grouping: start at `on`, continue while above `off`, bridge short gaps. */
export function detectEvents(windows, on, { offRatio = 0.5, gap = 0.5 } = {}) {
  const off = on * offRatio, out = [];
  let cur = null;
  for (const w of windows) {
    if (!finite(w.score)) continue;
    if (cur && w.start - cur.end > gap) cur = null;
    if (!cur && isHit(w, on)) { cur = { start: w.start, end: w.end, peak: w.score, windows: 1 }; out.push(cur); }
    else if (cur && isHit(w, off)) { cur.end = Math.max(cur.end, w.end); cur.peak = Math.max(cur.peak, w.score); cur.windows++; }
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
    const face = known.length ? Math.max(...known) >= 0.4 : null;
    return { ...e, mouth, smile, face, evidence: face ? 'model + face' : 'model only' };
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
    return { phase, n: a.length, hits: a.filter(w => isHit(w, threshold)).length, peak: a.length ? Math.max(...a.map(w => w.score)) : null };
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
    const face = known.length ? known.some(p => p.face) : null;
    return { ...e, face, people: list, evidence: face ? 'model + face' : 'model only' };
  });
}

/**
 * Compares detected events with the laughs people marked themselves: the only ground truth a real scan has. A tap comes
 * after the laugh began, so an event counts when it overlaps the seconds before the tap.
 */
export function checkMarks(events, marks, { before = 4, after = 1 } = {}) {
  const fits = (e, m) => e.start <= m.t + after && e.end >= m.t - before;
  return { marked: marks.length, found: marks.filter(m => events.some(e => fits(e, m))).length, unmarked: events.filter(e => !marks.some(m => fits(e, m))).length };
}
