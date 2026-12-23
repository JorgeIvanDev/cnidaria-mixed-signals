// One scan, start to finish, with no page, camera or model code: results go in, timed rows and events come out.
// The page supplies pictures and sound; the tests supply simulated people. All times are seconds since the scan began.
import { METRICS, Reading } from './measurement.js';
import { measureFace } from './face.js';
import { measurePose, PersonGuard } from './pose.js';
import { AudioPipeline, PitchTracker, level, readScores } from './audio.js';
import { corroborateGroup, detectEvents, effectiveThreshold, phaseOf } from './laughter.js';
import { PeopleTracker } from './people.js';
import { cropFor, faceBox, fromCrop, headBox, inCrop, tiles } from './roi.js';
import { AudioHistory, estimateLag, JumpGuard, LevelCurve } from './sync.js';
import { denoise, noiseProfile } from './denoise.js';
import { Calibrator } from './calibration.js';
import { Scheduler } from './scheduler.js';
import { OneEuro, finite, median } from './math.js';

export const CALIBRATION_SECONDS = 5;
const SWEEP = 1; // how often the whole scene is searched for faces
const SMALLEST = 0.12; // the face detector misses faces smaller than this share of the picture it is given
const BATCH_MS = 150; // most time spent on faces from one camera frame, when working in the background
const PITCH_BLOCK = 4096, SOUND_WAIT = 0.6; // samples; seconds a row waits for the sound of its moment
export const GRAINY = 3; // picture clarity below which more light would help
const round3 = x => Math.round(x * 1000) / 1000;

class Person {
  constructor() {
    this.rows = []; this.reading = new Reading(); this.calibrator = new Calibrator({ to: CALIBRATION_SECONDS }); this.late = false; this.restarts = 0;
    this.jumps = new JumpGuard(); this.mouth = []; // mouth opening over time, to compare with the sound
    this.face = null; this.pose = null; // latest points for the overlay
    this.tried = -1; this.misses = 0; this.lastFace = null; this.pace = 0; // seconds between face results
    this.bodyAt = null; // when the frame behind the pending body readings was taken
    this.unclear = null; this.unsure = false; this.doubts = []; this.withheld = 0;
    this.clarity = null; this.judged = -9; this.clarities = []; // picture quality, see vision-core.js
    this.seen = {}; this.smooth = {}; this.display = {}; // for the live tiles
  }
}

export class Scan {
  /** `classify` runs the sound model on 15600 samples at 16 kHz, or is null while it is not available. */
  constructor({ people = 1, seconds = 30, background = false, classify = null, emit = () => {}, log = () => {} } = {}) {
    Object.assign(this, { seconds, classify, emit, log });
    this.people = Array.from({ length: people }, () => new Person()); this.solo = people === 1;
    this.tracker = new PeopleTracker(people); this.guard = new PersonGuard(); this.ended = null;
    this.setBackground(background);
    this.available = { face: true, pose: true }; this.interrupted = { video: null, audio: false }; // video: the reason there are no new pictures
    this.frames = { camera: 0, face: 0, faceValid: 0, faceCrops: 0, pose: 0, poseValid: 0 }; this.delays = [];
    this.rows = []; this.waiting = []; this.inFlight = null; this.lastRow = -1; this.rowGap = seconds > 300 ? 0.2 : 0.06; // long scans store less
    this.swept = -9; this.tile = 0; this.cropCost = 25; this.turn = 0.2; // seconds between looks at one person
    this.windows = []; this.quiet = []; this.noise = null; this.noiseTried = false; this.sound = null; this.skipped = 0; this.soundFailures = 0;
    this.blocks = 0; this.silentBlocks = 0; this.clippedBlocks = 0; this.peak = null;
  }

  /** Whether the models run in a background worker, where they do not compete with the page and may use more time. */
  setBackground(on) { this.background = on; this.scheduler = new Scheduler(on ? { face: { hz: 15, duty: 0.55 }, pose: { hz: 5, duty: 0.25 } } : undefined); }

  // ---- Pictures ------------------------------------------------------------------------------------------
  /** Chooses the next model run for a frame captured at `at`, or null. Returns { kind, views: [crop or null], … }. */
  next(now, at, t, width, height) {
    for (const k of ['face', 'pose']) this.scheduler.get(k).enabled = this.available[k];
    const kind = this.scheduler.next(now); if (!kind) return null;
    const job = { kind, at, now, width, height, views: [null], ...(kind === 'face' ? this.aim(t, width, height) : {}) };
    this.inFlight = job; return job;
  }
  /** What a face run looks at: everyone's own crop from this same frame, or the whole scene. */
  aim(t, width, height) {
    const known = this.people.map((p, i) => ({ p, slot: this.tracker.live(i, t) })).filter(x => x.slot), missing = known.length < this.people.length;
    // The regular sweep is what notices extra people and new arrivals; search harder while someone is missing.
    if (!known.length || t - this.swept >= (missing ? SWEEP / 2 : SWEEP)) {
      this.swept = t; const parts = tiles(width, height), k = missing ? this.tile++ % (parts.length + 1) : 0;
      return { sweep: k ? 'part' : 'all', views: [k ? parts[k - 1] : null] };
    }
    const room = this.background ? Math.max(1, Math.floor(BATCH_MS / this.cropCost)) : 1, turn = known.sort((a, b) => a.p.tried - b.p.tried).slice(0, room);
    // A wrong size guess must not hide a face for good, so repeated misses try wider and tighter crops.
    for (const { p } of turn) if (p.tried >= 0) this.turn += 0.2 * (Math.min(t - p.tried, 3) - this.turn); this.tracker.paced(this.turn);
    return { views: turn.map(({ p, slot }) => { p.tried = t; return cropFor(slot, [1.8, 1.8, 2.8, 1.3][p.misses % 4]); }) };
  }
  /** Takes the result of a job from `next`. `t` is now; readings are filed under the time the frame was taken. */
  picture(job, result, t) {
    this.inFlight = null; const { kind, at, width, height } = job;
    this.scheduler.done(kind, job.now, result.ms); this.frames[kind]++; this.delays.push(t - at); if (this.delays.length > 200) this.delays.shift();
    if (kind === 'face') this.faces(job, result, at, t, width, height); else this.bodies(result, at, t, width, height);
  }
  /** A model run failed. After three in a row the model is switched off; returns true when that happens. */
  pictureFailed(job) {
    this.inFlight = null; for (const p of this.people) p.reading.missAll(job.kind, 'model error');
    if (!this.scheduler.failed(job.kind, job.now)) return false; this.available[job.kind] = false; return true;
  }

  faces(job, { views, ms }, at, t, width, height) {
    // Pool the faces from all crops of this frame. The same face can show up in two neighbouring crops: keep the better centred.
    const found = [];
    views.forEach((v, n) => { const crop = job.views[n]; v.faces.forEach((f, k) => {
      const points = crop ? fromCrop(f, crop, width, height) : f, box = faceBox(points, width, height), off = crop ? Math.hypot(box.x - crop.x - crop.side / 2, box.y - crop.y - crop.side / 2) / box.size : 0;
      const twin = found.findIndex(o => Math.hypot(o.box.x - box.x, o.box.y - box.y) < 0.35 * Math.max(o.box.size, box.size)), entry = { points, box, off, shapes: v.shapes[k], matrix: v.matrices[k], clarity: v.clarity?.[k] ?? null };
      if (twin < 0) found.push(entry); else if (off < found[twin].off) found[twin] = entry;
    }); });
    if (!job.sweep) { this.frames.faceCrops += job.views.length; this.cropCost += 0.2 * (ms / job.views.length - this.cropCost); }
    const sees = slot => job.views.some(v => (v ? inCrop(slot, v) && slot.size / v.side : slot.size / width) >= SMALLEST) ? 1 : 0;
    const { slots, stranger } = this.tracker.observe(found.map(f => f.box), at, { sees, fill: !!job.sweep });
    if (this.watch(stranger, at)) return;
    this.identify(slots, at); let valid = false;
    slots.forEach(({ index }, i) => {
      const p = this.people[i], looked = this.tracker.slots[i] ? sees(this.tracker.slots[i]) : job.sweep === 'all';
      if (p.unclear) { if (index >= 0) p.face = { t, points: found[index].points }; return; } // still drawn, not measured
      if (index < 0) { if (looked) { p.misses++; p.reading.missAll('face', 'no face'); if (p.face && t - p.face.t > 0.4) p.face = null; } return; }
      const f = found[index], m = measureFace(f.points, width, height, f.shapes, f.matrix, false, this.judge(p, f.clarity, at)); p.misses = 0;
      for (const key of p.jumps.check(m.values, at)) m.miss(key, 'tracking jump');
      if (p.lastFace !== null) p.pace += 0.2 * (Math.min(3, at - p.lastFace) - p.pace); p.lastFace = at; p.face = { t, points: f.points };
      if (finite(m.values.mouthOpen) && !p.unsure) { p.mouth.push({ t: at, v: m.values.mouthOpen }); if (p.mouth.length > 1500) p.mouth.splice(0, 300); }
      if (this.merge(p, m)) valid = true;
    });
    if (valid) this.frames.faceValid++;
    this.row(at);
  }
  /** Picture quality of a person's face, judged about twice a second. Light changes slowly, so it is held while a face is lost. */
  judge(p, clarity, at) {
    if (finite(clarity)) { p.clarities.push(clarity); p.clarity = Math.min(clarity, median(p.clarities.slice(-3))); p.judged = at; } // quick to doubt, slower to trust again
    else if (at - p.judged > 10) p.clarity = null;
    return p.clarity;
  }
  bodies({ poses, worlds, looks = [] }, at, t, width, height) {
    const heads = poses.map((p, k) => ({ k, box: headBox(p, width, height) })).filter(h => h.box);
    const { slots, stranger } = this.tracker.observe(heads.map(h => ({ ...h.box, rough: true })), at, { sees: slot => slot.size > 0.06 * height ? 1 : 0 });
    if (this.watch(stranger, at)) return;
    slots.forEach(({ index }, i) => { if (index >= 0) this.tracker.see(i, looks[heads[index].k], at); });
    this.identify(slots, at); let valid = false;
    slots.forEach(({ index }, i) => {
      const p = this.people[i]; if (p.unclear) return;
      // A lone participant whose head and shoulders are out of view can still be measured from the rest of the body.
      const k = index >= 0 ? heads[index].k : this.solo && poses.length === 1 && !heads.length ? 0 : -1, points = k < 0 ? null : poses[k];
      p.pose = { t, points }; p.bodyAt = at; if (this.merge(p, measurePose(points, width, height, worlds[k]))) valid = true;
    });
    if (valid) this.frames.poseValid++;
  }
  /** Merges one result into a person's pending reading. Returns whether the headline metric was measured. */
  merge(p, m) {
    const o = p.reading; Object.assign(o.why, m.why); Object.assign(o.values, m.values); Object.assign(o.q, m.q);
    for (const k of Object.keys(m.why)) { delete o.values[k]; delete o.q[k]; }
    for (const k of Object.keys(m.values)) delete o.why[k];
    return finite(m.values.headTilt) || finite(m.values.shoulderTilt);
  }

  // ---- Who is who ----------------------------------------------------------------------------------------
  /** Acts on a possible extra person. Returns true when this result must be discarded. */
  watch(suspect, at) {
    const verdict = this.guard.check(suspect, at); if (verdict === 'ok') return false;
    this.swept = -9; // look again at once instead of waiting for the next sweep
    if (verdict === 'stop') this.ended = this.solo ? 'Possible second person detected' : 'More people in view than agreed';
    // We cannot tell whose measurements these would be, so everyone's are dropped.
    for (const p of this.people) this.blank(p, this.solo ? 'possible second person' : 'more people than agreed');
    return true;
  }
  blank(p, why) { p.reading.missAll('face', why).missAll('pose', why); p.face = p.pose = null; p.seen = {}; }
  identify(slots, at) {
    slots.forEach((s, i) => { if (s.first && at > 2) this.restart(i, at, 'joined late'); });
    this.people.forEach((p, i) => { p.unclear = this.tracker.unclear(i, at); });
    for (const d of this.tracker.review(at)) {
      const p = this.people[d.slot], name = 'P' + (d.slot + 1); p.unclear ||= 'checking who is who'; // positions may just have been exchanged; start from the next picture
      if (d.sure && p.unsure) this.log(`${name}: recognised again by clothing`); else if (d.moved) this.log(`${name}: swapped places, told apart by clothing`); else if (!d.sure) this.log(d.alone ? `${name}: someone in different clothing came back at ${d.since.toFixed(1)} s; may be another person, readings are kept apart` : `${name}: cannot tell who is who since ${d.since.toFixed(1)} s; readings are kept apart until it is clear`);
      if (!d.sure || p.unsure || d.moved) { const doubt = { from: round3(d.from), until: round3(at), settled: d.sure, swapped: d.moved }; p.doubts.push(doubt); this.recall(p, d.from); this.emit('identity', { person: d.slot + 1, ...doubt }); }
      p.unsure = !d.sure;
    }
    for (const p of this.people) if (p.unclear) { p.withheld++; const face = p.face; this.blank(p, p.unclear); p.face = face; }
  }
  /** Readings since `from` could be another person's after all: mark the ones already written as well. */
  recall(p, from) {
    const n = this.people.indexOf(p); for (const r of this.waiting) { const mine = n ? r.people[n - 1] : r; if (mine.t >= from) mine.unsure = true; }
    for (let k = p.rows.length - 1; k >= 0 && p.rows[k].t >= from; k--) p.rows[k].unsure = true; p.mouth = p.mouth.filter(m => m.t < from);
  }
  /** Starts a new neutral baseline, for someone who arrived late or on request. */
  restart(i, at, why) { const p = this.people[i]; p.calibrator = new Calibrator({ from: at + 0.5, to: at + CALIBRATION_SECONDS }); p.late = true; p.smooth = {}; p.restarts++; this.log(`P${i + 1}: ${why}; measuring a new baseline`); }
  /** Advice worth showing right now, or null. */
  hint(t) {
    if (this.interrupted.video) return this.interrupted.video === 'camera frozen' ? 'The camera picture is frozen; trying to restart it. Sound is still measured.' : 'Something else is using the camera. Sound is still measured.';
    const near = this.people.map((p, i) => (p.unclear || p.unsure) && this.tracker.live(i, t) ? 'P' + (i + 1) : null).filter(Boolean);
    if (near.length > 1) return `${near.join(' and ')} are hard to tell apart. Leave a little space between you.`;
    const dim = this.people.map((p, i) => p.clarity !== null && p.clarity < GRAINY && this.tracker.live(i, t) ? 'P' + (i + 1) : null).filter(Boolean);
    return dim.length ? `The picture is dark and grainy${this.solo ? '' : ' around ' + dim.join(' and ')}. More light on the face gives finer readings.` : null;
  }

  // ---- Rows ----------------------------------------------------------------------------------------------
  /**
   * One row per face result, stamped with the time its frame was taken; each result is written once. The shared
   * microphone and person 1 are flat in the row, others are in row.people. Body readings may come from a slightly
   * earlier frame; `bodyT` says which. Sound for the same instant arrives slightly later, so rows wait for it in `tick`.
   */
  row(at) {
    if (at - this.lastRow < this.rowGap) return; this.lastRow = at;
    const write = (p, start) => { const out = p.reading.into(start); p.reading = new Reading(); if (p.bodyAt !== null) out.bodyT = round3(p.bodyAt); p.bodyAt = null; if (p.unsure) out.unsure = true; return out; };
    const row = write(this.people[0], { t: round3(at) }); if (!this.solo) row.people = this.people.slice(1).map((p, i) => write(p, { person: i + 2, t: round3(at) }));
    this.waiting.push(row); this.waiting.sort((a, b) => a.t - b.t);
  }
  /** Call often. Adds rows when no face result has come for a while, and completes rows whose sound has arrived. */
  tick(t, force = false) {
    for (const k of ['face', 'pose']) { const why = !this.available[k] ? 'model unavailable' : this.interrupted.video; if (why) for (const p of this.people) p.reading.missAll(k, why); }
    const pending = this.inFlight ? this.inFlight.at : Infinity; if (t - this.lastRow > Math.max(0.3, 1.5 * this.rowGap) && pending === Infinity) this.row(t - 0.05);
    while (this.waiting.length) {
      const row = this.waiting[0], block = this.interrupted.audio ? null : this.sound?.history.around(row.t, PITCH_BLOCK);
      // Wait for the sound of that moment, and for any frame still being processed that was taken earlier.
      if (!force && ((row.t > pending) || (!block && !this.interrupted.audio && t - row.t < SOUND_WAIT))) return;
      this.waiting.shift(); this.listen(block).into(row); this.store(row, t);
    }
  }
  listen(block) {
    const out = new Reading(); if (!block) return out.missAll('audio', this.interrupted.audio ? 'microphone interrupted' : 'no audio for this moment');
    const L = level(block), p = L.db === null ? { pitch: null, reason: L.reason } : this.sound.pitch.estimate(block);
    return out.set('db', L.db, 1 - Math.min(0.6, (L.clipped || 0) * 20), 'clipping', L.reason).set('pitch', p.pitch, p.pitch ? p.clarity : 1, 'no clear pitch', p.reason);
  }
  store(row, t) {
    this.rows.push(row);
    this.people.forEach((p, i) => {
      const mine = i ? row.people[i - 1] : row, last = p.rows[p.rows.length - 1]; p.rows.push(mine);
      // Reasons rarely change from row to row; sharing the object keeps long scans small in memory.
      if (last && Object.keys(mine.why).length === Object.keys(last.why).length && Object.entries(mine.why).every(([k, v]) => last.why[k] === v)) mine.why = last.why;
      for (const m of METRICS) if (finite(mine[m.key])) {
        p.seen[m.key] = { t, value: mine[m.key], q: mine.q[m.key] };
        p.display[m.key] = m.circular ? mine[m.key] : (p.smooth[m.key] ||= new OneEuro()).next(mine[m.key], mine.t);
      }
      if (mine.unsure) return; // could be someone else: not evidence of this person's neutral
      const had = p.calibrator.result; p.calibrator.add(mine);
      if (!had && p.calibrator.result) { const c = p.calibrator.counts(); this.log(`${this.solo ? 'B' : `P${i + 1} b`}aseline: ${c.ready} ready, ${c.unstable + c.drifting} not steady, ${c.insufficient} with too little data`); this.emit('calibration', { person: i + 1, metrics: p.calibrator.result }); }
    });
    this.emit('row', row);
  }
  /** Rows that certainly belong to this person. */
  trusted(p) { return p.rows.filter(r => !r.unsure); }

  // ---- Sound ---------------------------------------------------------------------------------------------
  /** `frame` = index of the first sample on the audio clock at `rate`; `arrival` = when the block reached us. */
  hear(samples, frame, rate, arrival) {
    const L = level(samples); this.blocks++;
    if (L.db === null) this.silentBlocks++; else { this.peak = Math.max(this.peak ?? -100, L.db); if (L.clipped > 0.001) this.clippedBlocks++; }
    this.sound ||= { pipeline: new AudioPipeline(rate), history: new AudioHistory(rate), curve: new LevelCurve(rate), pitch: new PitchTracker(rate) };
    const ready = this.sound.pipeline.push(samples, frame, arrival), from = frame / rate + this.sound.pipeline.offset; this.sound.history.push(samples, from); this.sound.curve.push(samples, from);
    if (!this.classify) return true;
    // After a stall several windows can arrive together; score the newest and leave the rest unmeasured.
    if (ready.length > 2) { this.skipped += ready.length - 2; ready.splice(0, ready.length - 2); }
    for (const w of ready) {
      if (w.start < -0.05 || w.end > this.seconds + 0.05 || level(w.samples).db === null) continue;
      if (!this.noiseTried && w.start >= CALIBRATION_SECONDS) this.learnNoise();
      let r; try { r = readScores(this.classify(this.noise ? denoise(w.samples, this.noise) : w.samples)); this.soundFailures = 0; } catch (e) { this.log('Audio inference: ' + String(e?.message || e).slice(0, 200)); if (++this.soundFailures >= 3) return false; continue; }
      if (!r) continue;
      if (w.end <= CALIBRATION_SECONDS) this.quiet.push({ samples: w.samples, db: level(w.samples).db, voice: Math.max(r.speech || 0, r.score || 0) });
      const start = Math.max(0, w.start), out = { ...r, start: round3(start), end: round3(w.end), cleaned: !!this.noise, phase: this.seconds === 30 ? phaseOf(start, w.end) : null };
      this.windows.push(out); this.emit('audio', out);
    }
    return true;
  }
  /** Learns the room's steady noise from the quietest voice-free part of the opening seconds. */
  learnNoise() {
    this.noiseTried = true; const calm = this.quiet.filter(q => q.voice < 0.2), low = Math.min(...calm.map(q => q.db)), use = calm.filter(q => q.db < low + 6);
    if (use.length >= 2) this.noise = noiseProfile(use.map(q => q.samples)); this.quiet = [];
    this.log(this.noise ? `Room noise learned at ${low.toFixed(0)} dBFS` : 'Room noise not learned: the opening seconds were not quiet');
  }
  /** Threshold in use: the chosen one, raised if this room already scores above it while quiet. */
  threshold(chosen) { return effectiveThreshold(chosen, this.windows.filter(w => w.end <= CALIBRATION_SECONDS + 0.05).map(w => w.score)); }
  events(chosen) { return corroborateGroup(detectEvents(this.windows, this.threshold(chosen).value), this.people.map(p => ({ rows: this.trusted(p), baseline: p.calibrator.result }))); }
  /** Delay between a person's mouth and the shared sound. Only meaningful for whoever is making it. */
  lag(p) { return this.sound ? estimateLag(this.sound.curve.points, p.mouth) : null; }
  delay() { return this.delays.length ? median(this.delays) : null; }

  finish(t) { this.inFlight = null; this.tick(t, true); for (const p of this.people) p.calibrator.finish(); }
}
