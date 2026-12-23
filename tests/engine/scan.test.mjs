// Whole scans, replayed without a browser. See world.mjs for what is simulated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { owners, simulate, talking } from './world.mjs';
import { exportData, reportText } from '../../src/engine/report.js';
import { Scan } from '../../src/engine/scan.js';
import { median } from '../../src/engine/math.js';
const RED = [0.7, -0.1, 0], BLUE = [-0.5, 0.4, -0.1], GREEN = [-0.4, -0.3, 0], WHITE = [0, 0, 0.5], finite = Number.isFinite;
const ease = u => { u = Math.min(1, Math.max(0, u)); return u * u * (3 - 2 * u); };
/** Path through [time, position, duration] steps. */
const via = (...p) => t => { for (let i = p.length - 1; i > 0; i--) if (t >= p[i][0]) return p[i - 1][1] + (p[i][1] - p[i - 1][1]) * ease((t - p[i][0]) / p[i][2]); return p[0][1]; };
const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= tol, `${m || ''} got ${a}, expected ${b} ±${tol}`);

test('a solo guided scan: baseline, noise, one laugh, and sound that matches each picture', () => {
  const { scan, log } = simulate([{ x: 640, size: 160, look: RED, talks: true, laughs: true }]); const [o] = owners(scan);
  assert.ok(o.right > 300 && !o.wrong && !o.unsure, JSON.stringify(o)); assert.equal(scan.people[0].calibrator.result.mouthOpen.status, 'ready'); assert.ok(scan.noise, log.join());
  const speech = scan.rows.filter(r => r.t > 6 && r.t < 15 && finite(r.db)); assert.ok(speech.filter(r => (r.db > -30) === talking(r.t)).length > 0.93 * speech.length);
  const e = scan.events(0.02); assert.equal(e.length, 1); near(e[0].start, 16, 1); near(e[0].end, 23, 1); assert.equal(e[0].face, true); near(scan.lag(scan.people[0]).seconds, 0, 0.03);
  for (let i = 1; i < scan.rows.length; i++) assert.ok(scan.rows[i].t > scan.rows[i - 1].t, 'rows are in time order');
});
test('readings carry the time the picture was taken, however slow the models are', () => {
  for (const faceMs of [8, 120, 300]) { const { scan } = simulate([{ x: 640, size: 160, talks: true }], { faceMs, seconds: 20 }), rows = scan.rows.filter(r => r.t > 6 && finite(r.mouthOpen)), open = 0.05; assert.ok(rows.length > 15); const same = rows.filter(r => (r.mouthOpen > open) === talking(r.t)).length; assert.ok(same >= rows.length - 2, `model takes ${faceMs} ms: ${same} of ${rows.length}`); }
});
test('four people far from the camera: all measured from the same frames, nobody mixed up', () => {
  const { scan } = simulate([1080, 800, 480, 200].map((x, i) => ({ x, size: 60, look: [RED, BLUE, GREEN, WHITE][i] })), { sound: false });
  for (const o of owners(scan)) assert.ok(o.right > 250 && !o.wrong && !o.unsure, JSON.stringify(o)); const full = scan.rows.filter(r => finite(r.headTilt) && r.people.every(p => finite(p.headTilt) && p.t === r.t)); assert.ok(full.length > 0.8 * scan.rows.length, `${full.length} of ${scan.rows.length}`);
});
test('slow phone on the main thread: fewer readings, still the right people', () => { const { scan } = simulate([{ x: 1000, size: 70, look: RED }, { x: 300, size: 70, look: BLUE }], { faceMs: 60, poseMs: 150, background: false, sound: false }); for (const o of owners(scan)) assert.ok(o.right > 40 && !o.wrong, JSON.stringify(o)); });
test('hidden meetings: different clothes keep everything, same clothes are set aside', () => {
  for (const end of [[350, 950], [950, 350]]) for (const look of [BLUE, RED]) for (let seed = 1; seed <= 4; seed++) {
    const { scan } = simulate([{ x: via([0, 950], [8, 660, 2], [13, end[0], 2]), size: 110, look: RED }, { x: via([0, 350], [8, 650, 2], [13, end[1], 2]), size: 90, look }], { sound: false, seed }), all = owners(scan);
    assert.ok(all.every(o => !o.wrong), JSON.stringify(all)); if (look === BLUE) assert.ok(all.every(o => !o.unsure && o.right > 200), JSON.stringify(all)); else { assert.ok(all.every(o => o.unsure > 50)); assert.ok(scan.people.every(p => scan.trusted(p).every(r => r.t < 13.5))); assert.match(reportText(scan, { chosen: 0.02 }), /could be someone else/); }
  }
});
test('people in different clothes cross at walking pace: no reading ends up with the wrong person', () => { // the seeds are scenes that went wrong unnoticed
  const line = (a, b) => t => t < 6 ? a : t > 10 ? b : a + (b - a) * (t - 6) / 4;
  for (const [faceMs, poseMs, fps, miss, seeds] of [[79, 175, 25, 0.1, [86, 1, 2, 3]], [120, 250, 15, 0.05, [5, 6, 7, 8]]]) for (const seed of seeds) {
    const { scan } = simulate([{ x: line(896, 384), size: 47.9, look: RED }, { x: line(384, 896), size: 48, look: BLUE }], { sound: false, seconds: 16, seed, faceMs, poseMs, fps, miss }), o = owners(scan);
    assert.ok(o.every(q => !q.wrong && q.right > 10), JSON.stringify([faceMs, seed, o])); assert.ok(scan.people.every(p => p.doubts.every(d => p.rows.filter(r => r.t >= d.from && r.t < d.until && finite(r.headTilt)).every(r => r.unsure))), 'everything inside a doubt is marked');
  }
});
test('same clothes and light from one side: trading places behind each other is never reported as certain', () => {
  for (const window of [2, -2]) for (const end of [[350, 950], [950, 350]]) for (let seed = 1; seed <= 4; seed++) {
    const { scan } = simulate([{ x: via([0, 950], [8, 640, 2], [13, end[0], 2]), size: 110, look: BLUE }, { x: via([0, 350], [8, 640, 2], [13, end[1], 2]), size: 90, look: BLUE }], { sound: false, seed, window, seconds: 24 }), all = owners(scan);
    assert.ok(all.every(o => !o.wrong), JSON.stringify([window, end, seed, all])); assert.ok(all.every(o => o.unsure > 40), JSON.stringify(all));
  }
});
test('four people on a slow phone, one look at a time: nobody is left out', () => { // before, one person could get 3 readings while another got 30
  for (const miss of [0.02, 0.15]) for (let seed = 1; seed <= 4; seed++) { const { scan } = simulate([1100, 790, 490, 180].map(x => ({ x, size: 48 })), { sound: false, seconds: 30, seed, miss, faceMs: 39, poseMs: 200, background: false, fps: 6 }), own = scan.people.map(p => p.rows.filter(r => finite(r.headTilt) && !r.unsure).map(r => r.headTilt)), n = own.map(x => x.length);
    assert.ok(Math.min(...n) >= 12 && Math.min(...n) > 0.4 * Math.max(...n), JSON.stringify([miss, seed, n])); own.forEach(x => { const m = median(x); assert.ok(x.every(v => Math.abs(v - m) < 5), 'one place, one person'); }); }
});
test('strangers: discarded at once, and the scan ends', () => {
  for (const [people, agreed, why] of [[[{ x: 700, size: 130 }, { x: 300, size: 110, from: 8 }], 1, /second person/], [[{ x: 900, size: 100 }, { x: 500, size: 100 }, { x: 200, size: 100, from: 8 }], 2, /More people/]]) { const { scan, ended } = simulate(people, { agreed, sound: false }); assert.match(scan.ended, why); assert.ok(ended > 8 && ended < 9.5, ended); assert.ok(owners(scan).every(o => !o.wrong)); }
});
test('a stranger who takes an absent person\'s place is kept out of their results', () => { const { scan } = simulate([{ x: 900, size: 100, look: RED }, { x: 400, size: 100, look: BLUE, until: 8 }, { x: 420, size: 100, look: GREEN, from: 11 }], { agreed: 2, sound: false }), all = owners(scan); assert.ok(all.every(o => !o.wrong), JSON.stringify(all)); assert.ok(all[1].unsure > 100 && all[0].unsure === 0); });
test('no bodies found: faces close to the camera still work', () => { const { scan } = simulate([{ x: 640, size: 220 }], { bodies: false, sound: false }); const [o] = owners(scan); assert.ok(o.right > 250 && !o.wrong, JSON.stringify(o)); });
test('occasional model errors are survived; a broken model is reported and its metrics marked missing', () => {
  const some = simulate([{ x: 640, size: 160 }], { sound: false, fail: (job, t) => Math.abs(t - 9) < 0.02 }); assert.equal(some.scan.available.face, true); assert.ok(owners(some.scan)[0].right > 250);
  const { scan } = simulate([{ x: 640, size: 160 }], { sound: false, seconds: 10, fail: job => job.kind === 'face' }); assert.equal(scan.available.face, false); assert.ok(scan.rows.length > 10 && scan.rows.every(r => !finite(r.headTilt)));
});
test('light goes down mid-scan: fine detail of a distant face stops, tilt goes on, and the person is told why', () => {
  const run = clarity => simulate([{ x: 640, size: 70 }], { sound: false, seconds: 16, clarity }).scan, scan = run(t => t < 8 ? 25 : 2.5), count = (k, a, b) => scan.rows.filter(r => r.t > a && r.t < b && finite(r[k])).length;
  assert.ok(count('mouthOpen', 1, 8) > 60 && count('mouthOpen', 9.5, 16) === 0, [count('mouthOpen', 1, 8), count('mouthOpen', 9.5, 16)]); assert.ok(count('headTilt', 9.5, 16) > 60);
  assert.equal(scan.rows.findLast(r => r.why.mouthOpen).why.mouthOpen, 'too dark or grainy'); assert.match(scan.hint(16), /dark and grainy/); assert.match(reportText(scan, { chosen: 0.02 }), /Picture clarity: \d+/); assert.equal(run(() => 25).hint(16), null);
});
test('a frozen camera is missing data with its own reason, and lowers coverage', () => {
  const scan = new Scan({ seconds: 10 }); for (let t = 0; t < 5; t += 0.05) { scan.interrupted.video = 'camera frozen'; scan.tick(t); } scan.finish(5);
  assert.ok(scan.rows.length > 8 && scan.rows.every(r => r.why.headTilt === 'camera frozen' && r.why.shoulderTilt === 'camera frozen')); assert.match(scan.hint(5), /frozen/); assert.match(reportText(scan, { chosen: 0.02, settings: { cameraFreezes: 1, cameraFrozenSeconds: 5 } }), /Camera picture froze once, 5 s/);
});
test('silence from the microphone is missing data, and rows still complete', () => { const { scan } = simulate([{ x: 640, size: 160 }], { sound: false, seconds: 8 }); assert.ok(scan.rows.length > 50); assert.ok(scan.rows.every(r => !finite(r.db) && r.why.db === 'no audio for this moment')); });
test('long scans store fewer rows and share repeated reasons', () => { const { scan } = simulate([{ x: 640, size: 160 }], { seconds: 301, sound: false, faceMs: 20 }); assert.ok(scan.rows.length < 301 * 5.5 && scan.rows.length > 301 * 3, scan.rows.length); assert.ok(new Set(scan.rows.map(r => r.why)).size < scan.rows.length / 3); });
test('the exported file is complete, valid JSON without unsure readings in its summaries', () => {
  const { scan } = simulate([{ x: 900, size: 100, look: RED, talks: true }, { x: 300, size: 100, look: BLUE }], { seconds: 12 }), d = JSON.parse(exportData(scan, { version: 'x', runtime: {}, complete: true, promptsFollowed: null, chosen: 0.02, states: {}, settings: {}, marks: [], errors: [], clock: 'captureTime' }));
  assert.equal(d.people.length, 2); assert.equal(d.rows.length, scan.rows.length); assert.equal(d.validated, false); near(d.people[0].summary.find(m => m.key === 'headTilt').median, 10, 1); near(d.people[1].summary.find(m => m.key === 'headTilt').median, -10, 1); assert.deepEqual(d.sharedAudio.map(m => m.key), ['db', 'pitch']);
});
