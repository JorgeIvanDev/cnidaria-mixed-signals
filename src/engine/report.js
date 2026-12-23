// Turns a finished scan into the on-page report and the exported file. No page code.
import { METRICS, summarise } from './measurement.js';
import { checkMarks, compare } from './laughter.js';
import { finite, median } from './math.js';

const SOURCE = Object.fromEntries(METRICS.map(m => [m.key, m.source]));
const audioOnly = list => list.filter(m => SOURCE[m.key] === 'audio'), notAudio = list => list.filter(m => SOURCE[m.key] !== 'audio');
const pct = x => x === null ? '—' : Math.round(100 * x) + '%';
const topReason = o => Object.entries(o).sort((a, b) => b[1] - a[1])[0]?.[0];
const line = m => m.median === null ? `${m.name}: Unavailable${topReason(m.missing) ? ' — ' + topReason(m.missing) : ''}`
  : `${m.name}: ${m.median.toFixed(2)} ${m.unit}${m.spread === null ? '' : ' ±' + m.spread.toFixed(2)} (${m.n} samples, ${pct(m.coverage)} coverage, conf ${m.confidence.toFixed(2)})`;

export function reportText(scan, { chosen, settings = {}, marks = [], soundReady = true }) {
  const e = scan.events(chosen), group = !scan.solo, moved = x => x.people.filter(p => p.face).map(p => 'P' + p.person).join(', '), delay = scan.delay(), own = checkMarks(e, marks);
  return [
    ...(group ? [`People: ${scan.people.length}`] : []),
    `Audio model: ${soundReady ? 'ready' : 'UNAVAILABLE'} · capture ${settings.capture || 'not started'}`,
    `Microphone blocks: ${scan.blocks} · no-signal ${scan.silentBlocks} · clipped ${scan.clippedBlocks} · gaps ${scan.sound?.pipeline.gaps ?? 0}`,
    'Peak level: ' + (scan.peak === null ? 'Unavailable' : scan.peak.toFixed(1) + ' dBFS'),
    `Audio windows: ${scan.windows.length} · skipped ${scan.skipped}`,
    `Valid face frames: ${scan.frames.faceValid}/${scan.frames.face} · body ${scan.frames.poseValid}/${scan.frames.pose}`,
    `Room noise ${scan.noise ? 'removed before scoring laughter' : 'not learned'} · picture-to-result delay ${delay === null ? '—' : Math.round(1000 * delay) + ' ms'}`,
    ...scan.people.map((p, i) => { const l = scan.lag(p); return l ? `Mouth-to-sound offset${group ? ' P' + (i + 1) : ''}: ${Math.round(l.seconds * 1000)} ms (match ${l.strength.toFixed(2)})` : null; }).filter(Boolean),
    ...(settings.cameraFreezes ? [`Camera picture froze ${settings.cameraFreezes === 1 ? 'once' : settings.cameraFreezes + ' times'}, ${settings.cameraFrozenSeconds} s in total`] : []),
    `Frames withheld (${group ? 'more people than agreed' : 'possible second person'}): ${scan.guard.total}`,
    marks.length ? `Self-marked laughs: ${own.marked} · ${own.found} detected${own.unmarked ? ` · ${own.unmarked} detected without a mark` : ''}` : 'Self-marked laughs: 0', '',
    'Candidate laughter events (not confirmed): ' + e.length,
    ...e.slice(0, 20).map(x => `  ${x.start.toFixed(1)}–${x.end.toFixed(1)} s · peak ${x.peak.toFixed(2)} · ${x.evidence}${x.face === null ? ' (face not measured)' : group && x.face ? ` (face moved: ${moved(x)})` : ''}`),
    ...(group && e.length ? ['  One microphone hears everyone: face movement does not prove who laughed.'] : []),
    ...(group ? ['', 'Shared audio', ...audioOnly(summarise(scan.rows)).map(line)] : []),
    ...scan.people.flatMap((p, i) => {
      const c = p.calibrator.counts(), kept = scan.trusted(p), out = p.rows.length - kept.length, all = summarise(kept);
      return ['', ...(group ? [`Person ${i + 1}`] : []), `Baseline metrics: ${c.ready} ready, ${c.unstable + c.drifting} not steady, ${c.insufficient} insufficient${p.late ? ' (measured late, may not be neutral)' : ''}`,
        ...(p.clarities.length ? [`Picture clarity: ${median(p.clarities).toFixed(0)} (${median(p.clarities) < 4.5 ? 'dark and grainy: fine detail was left out' : 'fine'})`] : []),
        ...p.doubts.map(d => `${d.from.toFixed(1)}–${d.until.toFixed(1)} s: ${d.settled ? (d.swapped ? 'swapped places, told apart by clothing' : 'recognised again by clothing') : 'could not tell who is who'}`),
        ...(out ? [`Left out because it could be someone else: ${out} of ${p.rows.length} rows`] : []), ...(group ? notAudio(all) : all).map(line)];
    }),
  ].join('\n');
}

export function exportData(scan, { version, runtime, complete, promptsFollowed, chosen, states, settings, marks, errors, clock }) {
  const th = scan.threshold(chosen), delay = scan.delay(), round = v => finite(v) ? Math.round(v * 1e4) / 1e4 : v;
  return JSON.stringify({
    version, runtime, mode: scan.seconds, complete, promptsFollowed, validated: false,
    conventions: 'Yaw + = subject\'s left, pitch + = chin up, roll + = toward subject\'s left shoulder; 0 = facing the camera. t is when the camera frame was taken, bodyT the frame behind the body readings. Missing keys were not measured; see why. Rows marked unsure could belong to someone else and are left out of the summaries.',
    threshold: { chosen, used: th.value, raisedForRoomNoise: th.raised }, states, capture: settings,
    audio: { blocks: scan.blocks, silentBlocks: scan.silentBlocks, clippedBlocks: scan.clippedBlocks, gaps: scan.sound?.pipeline.gaps ?? 0, peakDbfs: scan.peak, skippedWindows: scan.skipped, noiseLearned: !!scan.noise },
    frames: scan.frames, withheldFrames: scan.guard.total, performance: { ...scan.scheduler.stats(), pictureToResultMs: delay === null ? null : 1000 * delay }, frameClock: clock,
    people: scan.people.map((p, i) => ({ person: i + 1, calibration: p.calibrator.result, baselineLate: p.late, restarts: p.restarts, doubts: p.doubts, withheldResults: p.withheld, pictureClarity: median(p.clarities), unsureRows: p.rows.length - scan.trusted(p).length, mouthToSound: scan.lag(p), summary: notAudio(summarise(scan.trusted(p))) })),
    ownMarks: checkMarks(scan.events(chosen), marks), sharedAudio: audioOnly(summarise(scan.rows)), events: scan.events(chosen), phaseComparison: scan.seconds === 30 ? compare(scan.windows, th.value) : null, marks, windows: scan.windows, rows: scan.rows, errors,
  }, (k, v) => round(v));
}
