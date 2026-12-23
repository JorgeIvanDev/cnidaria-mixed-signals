// Capture, inference and page wiring. All measurement logic lives in ./engine and is tested without a browser.
// Dashboards should listen for the ms:* events below rather than edit this file.
import { METRICS, Reading, summarise } from './engine/measurement.js';
import { measureFace } from './engine/face.js';
import { measurePose, PersonGuard } from './engine/pose.js';
import { AudioPipeline, PitchTracker, level, readScores } from './engine/audio.js';
import { compare, corroborateGroup, DEFAULT_THRESHOLD, detectEvents, effectiveThreshold, isHit, phaseAt, phaseOf } from './engine/laughter.js';
import { MAX_PEOPLE, PeopleTracker } from './engine/people.js';
import { cropFor, faceBox, fromCrop, headBox, tiles as frameTiles } from './engine/roi.js';
import { AudioHistory, estimateLag, frameTime, JumpGuard, LevelCurve } from './engine/sync.js';
import { denoise, noiseProfile } from './engine/denoise.js';
import { Vision, VISION_RUNTIME } from './vision.js';
import { Calibrator } from './engine/calibration.js';
import { Scheduler } from './engine/scheduler.js';
import { LandmarkSmoother, OneEuro, finite, median } from './engine/math.js';

const VERSION = '0.8.0-engine';
const AUDIO_RUNTIME = '0.10.22-rc.20250304';
const AUDIO_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@' + AUDIO_RUNTIME;
const MODELS = 'https://storage.googleapis.com/mediapipe-models/';
const CALIBRATION_SECONDS = 5, ROW_INTERVAL = 0.1, FRESH_SECONDS = 0.8, SWEEP_SECONDS = 1, MODEL_WAIT = 90000;
// Mesh lines for the overlay only, as landmark index pairs.
const BODY_LINES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [27, 29], [29, 31], [28, 30], [30, 32]];

const $ = id => document.getElementById(id);
const video = $('v'), overlay = $('overlay'), ctx = overlay.getContext('2d'), plot = $('plot'), g = plot.getContext('2d');
const emit = (name, detail) => document.dispatchEvent(new CustomEvent('ms:' + name, { detail }));
const withTimeout = (promise, ms, message) => { let id; return Promise.race([promise, new Promise((_, no) => { id = setTimeout(() => no(Error(message)), ms); })]).finally(() => clearTimeout(id)); };

// ---- State -----------------------------------------------------------------------------------------------
// `token` invalidates every async continuation from an earlier start().
let mode = 30, count = 1, chosen = 0, token = 0, active = false, pending = false, finished = false, s = null;
// Models outlive a scan: reloading them on every start is slow and grows WebAssembly memory on phones.
const models = { audio: null, vision: new Vision(), mesh: [] };
let loadingAudio = null, loadingVision = Promise.resolve();
const states = { face: 'OFF', pose: 'OFF', audio: 'OFF' };

const newPerson = () => ({
  rows: [], calibrator: new Calibrator({ to: CALIBRATION_SECONDS }), late: false, restarts: 0, unclear: 0,
  smoother: new LandmarkSmoother(), smooth: {}, display: {}, seen: {}, face: null, pose: null, reading: new Reading(),
  jumps: new JumpGuard(), faceAt: null, tried: -1, misses: 0, isUnclear: false, mixUps: [], mouth: [],
});
const newSession = () => ({
  people: Array.from({ length: count }, newPerson), tracker: new PeopleTracker(count),
  mode, startedAt: 0, complete: false, rows: [], windows: [], marks: [], logs: [], errors: [],
  stream: null, ac: null, nodes: [], history: null, level: null, noise: null, quiet: [], waiting: [], pipeline: null, pitch: null, settings: {},
  blocks: 0, peak: null, clippedBlocks: 0, silentBlocks: 0, preflight: false, audioFailures: 0,
  scheduler: new Scheduler(), guard: new PersonGuard(),
  frames: { camera: 0, face: 0, faceValid: 0, pose: 0, poseValid: 0 }, frameReady: false, frameAt: 0, clockSource: null, lastVideoTime: -1, swept: -9, tile: 0, visionDelay: [],
  lastRow: -1, lastUi: -1, raf: 0, vfc: 0, wake: null, interrupted: { video: false, audio: false },
});
s = newSession();

const threshold = () => Number($('threshold').value);
const time = () => Math.max(0, (performance.now() - s.startedAt) / 1000);
const clock = t => String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(Math.floor(t % 60)).padStart(2, '0');
const status = text => { $('status').textContent = text; };
function log(text) { s.logs.push(text); if (s.logs.length > 400) s.logs.splice(0, 200); $('log').textContent = s.logs.slice(-20).join('\n'); }
function fail(where, e) { const m = where + ': ' + String(e?.message || e).slice(0, 250); if (s.errors.length < 100) s.errors.push(m); log(m); }
function setState(k, v) { states[k] = v; $(k + 'State').textContent = k.toUpperCase() + ': ' + v; emit('state', { ...states }); }

// ---- Controls --------------------------------------------------------------------------------------------
// Group scans: every person ticks their own box. The first box is the page's original consent box.
const make = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props);
const consentLabel = $('consent').closest('label'), soloText = consentLabel.querySelector('span').textContent;
const agreement = i => `Person ${i}: I am an adult, I chose to be in this scan, and I agree to my face, body and voice being measured on this device, and to model downloads from external hosts.`;
const countRow = make('div', '', { className: 'modes', id: 'peopleCount' }); countRow.style.gridTemplateColumns = 'repeat(4,minmax(0,1fr))'; countRow.setAttribute('role', 'group'); countRow.setAttribute('aria-label', 'Number of people');
const countButtons = Array.from({ length: MAX_PEOPLE }, (_, i) => make('button', i ? `${i + 1} people` : '1 person', { type: 'button', onclick: () => setCount(i + 1) })); countRow.append(...countButtons);
const extraConsent = Array.from({ length: MAX_PEOPLE - 1 }, (_, i) => { const l = make('label', ''), b = make('input', '', { type: 'checkbox', id: 'consent' + (i + 2) }); l.append(b, make('span', agreement(i + 2))); return l; });
const groupNote = make('small', 'Count everyone in view or earshot. Each person ticks their own box; if anyone unticks it, the scan stops.');
countRow.style.marginTop = '8px'; consentLabel.before(countRow); consentLabel.after(...extraConsent, groupNote);
const boxes = [$('consent'), ...extraConsent.map(l => l.querySelector('input'))];
const allAgreed = () => boxes.slice(0, count).every(b => b.checked);
function clearConsent() { for (const b of boxes) b.checked = false; }
function setCount(n) {
  if (active || pending) return;
  if (n !== count) clearConsent(); // agreeing to a solo scan is not agreeing to a group one
  count = n; countButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(i + 1 === n)));
  consentLabel.querySelector('span').textContent = n > 1 ? agreement(1) : soloText;
  extraConsent.forEach((l, i) => { l.hidden = i + 2 > n; l.style.display = l.hidden ? 'none' : ''; }); groupNote.hidden = n === 1; controls();
}
const MODES = [['cal', 30], ['quick', 60], ['long', 1800]];
function controls() {
  const busy = active || pending;
  $('start').disabled = busy || !allAgreed(); $('stop').disabled = !busy;
  for (const b of countButtons) b.disabled = busy;
  for (const [k] of MODES) $(k).disabled = busy;
  $('mark').disabled = !active; $('export').disabled = !finished || busy; $('followed').disabled = !(s.complete && s.mode === 30);
}
for (const [k, n] of MODES) $(k).onclick = () => { mode = n; for (const [j, m] of MODES) $(j).setAttribute('aria-pressed', String(m === n)); };

const tiles = {};
for (const m of METRICS) {
  const tile = document.createElement('div'), name = document.createElement('small'), value = document.createElement('b'), note = document.createElement('small');
  tile.className = 'metric'; tile.dataset.metric = m.key; name.textContent = m.name; value.id = m.key; value.textContent = '—'; note.textContent = m.unit;
  tile.append(name, value, note); $('metrics').append(tile); tiles[m.key] = { tile, value, note };
}
// Which participant the tiles and the mouth trace show.
const COLOURS = ['#8affad', '#ffb86b', '#d7a0ff', '#78e2e2'], personRow = make('div', '', { className: 'modes', id: 'personTabs', hidden: true }); $('metrics').before(personRow);
function choosePerson(i) { chosen = i; [...personRow.children].forEach((b, k) => b.setAttribute('aria-pressed', String(k === i))); if (active) showMetrics(time()); paint(); }
function buildTabs() {
  chosen = 0; personRow.hidden = s.people.length === 1; personRow.style.display = personRow.hidden ? 'none' : ''; personRow.style.gridTemplateColumns = `repeat(${s.people.length},minmax(0,1fr))`; personRow.style.marginBottom = '8px';
  personRow.replaceChildren(...s.people.map((p, i) => { const b = make('button', 'P' + (i + 1), { type: 'button', onclick: () => choosePerson(i) }); b.style.borderColor = COLOURS[i]; b.setAttribute('aria-pressed', String(i === 0)); return b; }));
}
const calChip = document.createElement('span'); calChip.id = 'calState'; calChip.textContent = 'BASELINE: OFF'; $('audioState').after(calChip);

function reset() {
  s = newSession(); finished = false; buildTabs();
  $('followed').checked = false; $('timer').textContent = '00:00'; $('cue').textContent = 'Ready'; $('summary').textContent = 'Not run yet.';
  $('log').textContent = ''; $('count').textContent = '0 samples'; calChip.textContent = 'BASELINE: OFF';
  for (const m of METRICS) showMetric(m, null, m.unit);
  for (const k of ['score', 'top', 'hits', 'groups']) $(k).textContent = '—';
  for (const k of ['face', 'pose', 'audio']) setState(k, 'OFF');
  render(); paint();
}

// ---- Models ----------------------------------------------------------------------------------------------
async function createAudio() {
  const m = await import(AUDIO_CDN + '/audio_bundle.mjs'), files = await m.FilesetResolver.forAudioTasks(AUDIO_CDN + '/wasm');
  const c = await m.AudioClassifier.createFromOptions(files, { baseOptions: { modelAssetPath: MODELS + 'audio_classifier/yamnet/float32/1/yamnet.tflite' }, maxResults: 521, scoreThreshold: 0 });
  const check = readScores(c.classify(new Float32Array(15600), 16000));
  if (!check) { c.close(); throw Error('No preflight categories'); }
  if (check.score === null) { c.close(); throw Error('Model reports no laughter categories'); }
  models.audio = c;
}
/** Loads are shared between scans, so stopping during a download does not waste it. */
async function loadModels(id) {
  setState('audio', 'LOADING'); setState('face', 'LOADING'); setState('pose', 'LOADING');
  s.loading = 'sound model';
  try {
    if (!models.audio) await (loadingAudio ||= createAudio().finally(() => { loadingAudio = null; }));
    if (id !== token) return;
    s.preflight = true; setState('audio', 'READY'); log('Audio model ready · ' + AUDIO_RUNTIME);
  } catch (e) { if (id !== token) return; setState('audio', 'FAILED'); fail('Audio initialization', e); }
  let r; const n = s.people.length;
  // One load at a time: a second scan started during a download waits for it instead of racing it.
  try { r = await (loadingVision = loadingVision.catch(() => {}).then(() => models.vision.init(n, stage => { if (id === token) s.loading = stage; }))); } catch (e) { r = { errors: { face: e, pose: e } }; }
  if (id !== token) return;
  for (const k of ['face', 'pose']) if (r[k]) setState(k, 'READY'); else { setState(k, 'FAILED'); fail(k + ' initialization', r.errors[k] || 'unavailable'); }
  if (r.mesh?.length) models.mesh = r.mesh;
  s.settings.vision = models.vision.where; log('Vision runs ' + (models.vision.where === 'worker' ? 'in the background' : 'on the main thread' + (models.vision.reason ? ' (' + models.vision.reason + ')' : '')));
}
function closeModels() { try { models.audio?.close(); } catch { /* already closed */ } models.audio = null; models.vision.close(); }

// ---- Capture ---------------------------------------------------------------------------------------------
async function start() {
  if (active || pending || !allAgreed()) return;
  reset(); pending = true; const id = ++token, me = s; controls(); status('Requesting devices…');
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    me.ac = new AC(); me.ac.resume().catch(() => {}); // must begin inside the tap for iOS
    // Voice processing would suppress laughter as noise and rescale loudness, so ask for the raw microphone.
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    if (id !== token) { stream.getTracks().forEach(t => t.stop()); return; }
    me.stream = stream;
    for (const t of stream.getTracks()) {
      t.onended = () => { if (id === token) stop('Capture ended'); };
      // iOS mutes tracks during calls, Siri or when another app takes the device.
      t.onmute = () => { if (id === token) { me.interrupted[t.kind] = true; log(t.kind + ' interrupted by the system'); } };
      t.onunmute = () => { if (id === token) { me.interrupted[t.kind] = false; log(t.kind + ' resumed'); } };
    }
    const as = stream.getAudioTracks()[0]?.getSettings?.() || {}, vs = stream.getVideoTracks()[0]?.getSettings?.() || {};
    me.settings = { echoCancellation: as.echoCancellation ?? null, noiseSuppression: as.noiseSuppression ?? null, autoGainControl: as.autoGainControl ?? null, sampleRate: me.ac.sampleRate, frameRate: vs.frameRate ?? null };
    video.srcObject = stream; video.hidden = overlay.hidden = false; $('placeholder').hidden = true;
    await withTimeout(video.play(), 8000, 'Camera preview did not start'); if (id !== token) return;
    if (me.ac.state !== 'running') await withTimeout(me.ac.resume(), 5000, 'Audio did not start; tap Start again').catch(e => fail('Audio', e));
    if (id !== token) return;
    me.ac.onstatechange = () => {
      if (id !== token) return;
      log('Audio context ' + me.ac.state);
      if (me.ac.state !== 'running') me.ac.resume().catch(() => {});
    };
    await connectAudio(me, id); if (id !== token) return;
    log(`Camera ${video.videoWidth} × ${video.videoHeight} · mic ${me.ac.sampleRate} Hz`);
    if (me.settings.autoGainControl || me.settings.noiseSuppression) log('Browser kept voice processing on: loudness is not comparable between sessions.');
    // The baseline is measured in the first seconds, so the clock must not start before the models can see.
    const began = performance.now(), told = () => { if (id === token) status(`Loading ${me.loading || 'models'}… ${Math.round((performance.now() - began) / 1000)} s`); }, ticker = setInterval(told, 1000);
    let timer; told();
    try { await Promise.race([loadModels(id), new Promise(r => { timer = setTimeout(r, MODEL_WAIT); })]); } finally { clearTimeout(timer); clearInterval(ticker); }
    if (id !== token) return;
    me.settings.loadSeconds = Math.round((performance.now() - began) / 100) / 10;
    for (const k of ['audio', 'face', 'pose']) if (states[k] === 'LOADING') log(k + ' model is still loading; it will join the scan when ready');
    pending = false; active = true; me.startedAt = performance.now(); $('hud').textContent = 'LIVE / LOCAL'; status('Scan active.');
    controls(); watchFrames(id); keepAwake(id); me.raf = requestAnimationFrame(tick);
  } catch (e) { if (id === token) { fail('Startup', e); stop('Unable to start'); } }
}

async function connectAudio(me, id) {
  const ac = me.ac, src = ac.createMediaStreamSource(me.stream), mute = ac.createGain();
  mute.gain.value = 0; mute.connect(ac.destination);
  me.pitch = new PitchTracker(ac.sampleRate); me.history = new AudioHistory(ac.sampleRate); me.level = new LevelCurve(ac.sampleRate); me.nodes.push(src, mute);
  const receive = (samples, frame) => { if (active && id === token) onAudio(samples, frame); };
  try {
    if (!ac.audioWorklet) throw Error('not supported');
    await withTimeout(ac.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url)), 5000, 'timed out');
    if (id !== token) return;
    const node = new AudioWorkletNode(ac, 'ms-capture', { numberOfOutputs: 1 });
    node.port.onmessage = e => receive(e.data.samples, e.data.frame);
    src.connect(node); node.connect(mute); me.nodes.push(node); me.settings.capture = 'AudioWorklet';
  } catch (e) {
    if (id !== token) return;
    const node = ac.createScriptProcessor(4096, 1, 1); let expected = 0;
    node.onaudioprocess = ev => {
      // playbackTime jitters, and some WebKit versions omit it: trust it only for jumps of half a block or more.
      const at = Math.round(ev.playbackTime * ac.sampleRate); if (Math.abs(at - expected) > 2048) expected = at;
      receive(new Float32Array(ev.inputBuffer.getChannelData(0)), expected); expected += 4096;
    };
    src.connect(node); node.connect(mute); me.nodes.push(node); me.settings.capture = 'ScriptProcessor';
    log('AudioWorklet unavailable (' + e.message + '); using fallback capture.');
  }
}

function onAudio(samples, frame) {
  const L = level(samples); s.blocks++;
  if (L.db === null) s.silentBlocks++; else { s.peak = Math.max(s.peak ?? -100, L.db); if (L.clipped > 0.001) s.clippedBlocks++; }
  s.pipeline ||= new AudioPipeline(s.ac.sampleRate);
  const ready = s.pipeline.push(samples, frame, time());
  const from = frame / s.ac.sampleRate + s.pipeline.offset; s.history.push(samples, from); s.level.push(samples, from);
  if (states.audio !== 'READY' || !models.audio) return;
  // After a stall several windows can arrive together; classify the newest and leave the rest unmeasured.
  if (ready.length > 2) { s.skipped = (s.skipped || 0) + ready.length - 2; ready.splice(0, ready.length - 2); }
  for (const w of ready) {
    if (w.start < -0.05 || w.end > s.mode + 0.05 || level(w.samples).db === null) continue;
    try {
      if (!s.noise && !s.quiet.done && w.start >= CALIBRATION_SECONDS) learnNoise();
      const r = readScores(models.audio.classify(s.noise ? denoise(w.samples, s.noise) : w.samples, 16000)); s.audioFailures = 0;
      if (!r) continue;
      if (w.end <= CALIBRATION_SECONDS) s.quiet.push({ samples: w.samples, db: level(w.samples).db, voice: Math.max(r.speech || 0, r.score || 0) });
      const row = { ...r, start: Math.max(0, w.start), end: w.end, cleaned: !!s.noise, phase: s.mode === 30 ? phaseOf(Math.max(0, w.start), w.end) : null };
      s.windows.push(row); $('score').textContent = r.score === null ? '—' : r.score.toFixed(3); $('top').textContent = r.top; emit('audio', row);
    } catch (e) { fail('Audio inference', e); if (++s.audioFailures >= 3) { setState('audio', 'FAILED'); return; } }
  }
}

/** Learns the room's steady noise from the quietest voice-free part of the opening seconds. */
function learnNoise() {
  const calm = s.quiet.filter(q => q.voice < 0.2), low = Math.min(...calm.map(q => q.db)), use = calm.filter(q => q.db < low + 6);
  if (use.length >= 2) s.noise = noiseProfile(use.map(q => q.samples));
  log(s.noise ? `Room noise learned at ${low.toFixed(0)} dBFS` : 'Room noise not learned: the opening seconds were not quiet'); s.quiet = Object.assign([], { done: true });
}

/** Counts real camera frames. V0.5 counted one frame many times. */
function watchFrames(id) {
  if (!video.requestVideoFrameCallback) return;
  const next = (now, meta) => { if (id !== token) return; const f = frameTime(meta, performance.now()); s.frameAt = f.at; s.clockSource = f.source; s.frames.camera++; s.frameReady = true; s.vfc = video.requestVideoFrameCallback(next); };
  s.vfc = video.requestVideoFrameCallback(next);
}
function newFrame() {
  if (video.readyState < 2 || s.interrupted.video) return false;
  if (video.requestVideoFrameCallback) return s.frameReady;
  if (video.currentTime !== s.lastVideoTime) { s.lastVideoTime = video.currentTime; s.frameAt = performance.now(); s.clockSource = 'callback'; s.frames.camera++; s.frameReady = true; }
  return s.frameReady;
}
async function keepAwake(id) {
  try { const w = await navigator.wakeLock?.request('screen'); if (id !== token) w?.release(); else s.wake = w; } catch { /* optional */ }
}

// ---- Scan loop -------------------------------------------------------------------------------------------
const CUES = { quiet: 'Face the camera, relax, stay quiet', speech: 'Speak normally', laughter: 'Laugh or giggle naturally', quiet_end: 'Stay quiet again' };
function tick() {
  if (!active) return;
  const t = time();
  if (t >= s.mode) { s.complete = true; stop('Scan complete'); return; }
  $('timer').textContent = clock(t);
  $('cue').textContent = s.mode === 30 ? CUES[phaseAt(t)] : t < CALIBRATION_SECONDS ? CUES.quiet : 'Self-scan active';
  if (!models.vision.busy && newFrame()) look(token);
  if (t - s.lastRow >= ROW_INTERVAL) { s.lastRow = t; sample(t); }
  settle(t);
  if (t - s.lastUi >= 0.5) { s.lastUi = t; showMetrics(t); render(); paint(); }
  s.raf = requestAnimationFrame(tick);
}

/** What the next face run should look at: someone's own crop, or the whole scene. */
function aim(t) {
  const known = s.people.map((p, i) => ({ p, i, slot: s.tracker.live(i, t) })).filter(x => x.slot);
  const missing = known.length < s.people.length;
  // The regular sweep is what notices extra people and new arrivals; search harder while someone is missing.
  if (!known.length || t - s.swept >= (missing ? SWEEP_SECONDS / 2 : SWEEP_SECONDS)) {
    s.swept = t; const list = frameTiles(video.videoWidth, video.videoHeight), k = missing ? s.tile++ % (list.length + 1) : 0;
    return k ? { sweep: true, part: true, crop: list[k - 1] } : { sweep: true, crop: null };
  }
  const next = known.sort((a, b) => a.p.tried - b.p.tried)[0]; next.p.tried = t;
  return { person: next.i, crop: cropFor(next.slot, [1.8, 1.8, 2.8, 1.3][next.p.misses % 4]) }; // a wrong size guess must not hide a face for good
}
/** One vision step: pick a model, wait for it without blocking the page, then use the result at the frame's own time. */
async function look(id) {
  for (const k of ['face', 'pose']) s.scheduler.get(k).enabled = states[k] === 'READY';
  const now = performance.now(), kind = s.scheduler.next(now); if (!kind) return;
  s.frameReady = false;
  const at = Math.max(0, (s.frameAt - s.startedAt) / 1000), plan = kind === 'face' ? aim(time()) : {}, w = video.videoWidth, h = video.videoHeight;
  let r;
  try { r = await models.vision.run(kind, video, plan.crop, now); }
  catch (e) {
    if (id !== token) return;
    fail(kind + ' inference', e); for (const p of s.people) p.reading.missAll(kind, 'model error'); if (s.scheduler.failed(kind, now)) setState(kind, 'FAILED'); return;
  }
  if (id !== token || !active) return;
  s.scheduler.done(kind, now, r.ms); s.frames[kind]++; s.visionDelay.push(time() - at); if (s.visionDelay.length > 200) s.visionDelay.shift();
  if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; }
  if (kind === 'face') onFaces(r, plan, at, w, h); else onBodies(r, at, w, h);
}

/** Judges whether anyone beyond the agreed number is in view. Returns true when this result must be discarded. */
function guard(suspect, t) {
  const solo = s.people.length === 1, verdict = s.guard.check(suspect, t);
  if (verdict === 'stop') { stop(solo ? 'Possible second person detected' : 'More people in view than agreed'); return true; }
  if (verdict === 'ok') return false;
  // We cannot tell whose measurements these would be, so everyone's are dropped.
  for (const p of s.people) { p.reading.missAll('face', solo ? 'possible second person' : 'more people than agreed').missAll('pose', solo ? 'possible second person' : 'more people than agreed'); p.face = p.pose = null; p.seen = {}; }
  drawOverlay(time()); return true;
}
/** Someone arrived late, came back, or may have swapped places: their old neutral no longer applies. */
function restart(i, t, why) {
  const p = s.people[i]; p.calibrator = new Calibrator({ from: t + 0.5, to: t + CALIBRATION_SECONDS }); p.late = true; p.smooth = {}; p.jumps = new JumpGuard(); p.restarts++; log(`P${i + 1}: ${why}; measuring a new baseline`);
}
function arrivals(slots, t) { slots.forEach((a, i) => { if (a.first && t > 2) restart(i, t, 'joined late'); else if (a.restart) restart(i, t, 'returned'); }); }
/** Refreshes who is too close to whom. */
function tangles(t) {
  const over = s.tracker.overlapping(t);
  for (const i of s.tracker.untangled(t)) { s.people[i].mixUps.push(Math.round(t * 100) / 100); restart(i, t, 'separated after overlapping, may have swapped'); }
  s.people.forEach((p, i) => { p.isUnclear = over.has(i); if (p.isUnclear) { p.unclear++; p.pose = null; p.seen = {}; p.reading.missAll('face', 'people overlapping').missAll('pose', 'people overlapping'); } });
}

function onFaces(r, plan, t, w, h) {
  const found = plan.crop ? r.faces.map(f => fromCrop(f, plan.crop, w, h)) : r.faces, boxes = found.map(f => faceBox(f, w, h)), mine = s.people.map(() => -1);
  if (plan.sweep) {
    // Partial sweeps cannot see everyone, so they only fill empty places; they never re-pair people already tracked.
    if (plan.part) {
      const fresh = boxes.map((b, k) => ({ b, k })).filter(x => !s.tracker.slots.some((q, i) => s.tracker.live(i, t) && Math.hypot(q.x - x.b.x, q.y - x.b.y) < 0.6 * Math.max(q.size, x.b.size)));
      const all = [...s.tracker.slots.map((_, i) => s.tracker.live(i, t)).filter(Boolean), ...fresh.map(x => x.b)], a = s.tracker.assign(all, t), first = all.length - fresh.length;
      if (guard(a.unplaced > 0, t)) return; arrivals(a.slots, t); a.slots.forEach((q, i) => { if (q.index >= first) mine[i] = fresh[q.index - first].k; });
    } else { const a = s.tracker.assign(boxes, t); if (guard(a.unplaced > 0, t)) return; arrivals(a.slots, t); a.slots.forEach((q, i) => { mine[i] = q.index; }); }
  } else {
    const c = s.tracker.claim(plan.person, boxes, t);
    if (guard(c.strangers > 0 && s.tracker.allLive(t), t)) return;
    mine[plan.person] = c.index;
  }
  tangles(t); let valid = false;
  mine.forEach((k, i) => {
    const p = s.people[i]; if (p.isUnclear) return;
    if (k >= 0) p.misses = 0; else if (plan.person === i) p.misses++;
    if (k < 0) { if (plan.person === i || (plan.sweep && !s.tracker.live(i, t))) { p.reading.missAll('face', 'no face'); if (p.face && t - p.face.t > 0.4) p.face = null; } return; }
    const m = measureFace(found[k], w, h, r.shapes[k], r.matrices[k]);
    for (const key of p.jumps.check(m.values, t)) m.miss(key, 'tracking jump');
    p.face = { t: time(), points: found[k] }; p.faceAt = t; if (finite(m.values.mouthOpen)) { p.mouth.push({ t, v: m.values.mouthOpen }); if (p.mouth.length > 1200) p.mouth.splice(0, 200); }
    if (apply(p, m)) valid = true;
  });
  if (valid) s.frames.faceValid++;
  drawOverlay(time());
}
function onBodies(r, t, w, h) {
  const heads = r.poses.map(p => headBox(p, w, h)), use = heads.map((b, k) => ({ b, k })).filter(x => x.b), a = s.tracker.assign(use.map(x => ({ ...x.b, rough: true })), t);
  if (guard(a.unplaced > 0 || r.poses.length > s.people.length, t)) return;
  arrivals(a.slots, t); tangles(t); let valid = false;
  a.slots.forEach((q, i) => {
    const p = s.people[i]; if (p.isUnclear) return;
    // A lone participant whose head is not visible can still be measured from the body.
    const k = q.index >= 0 ? use[q.index].k : s.people.length === 1 && r.poses.length === 1 && !heads[0] ? 0 : -1, points = k < 0 ? null : r.poses[k];
    p.pose = { t: time(), points }; if (apply(p, measurePose(points, w, h, r.worlds[k]))) valid = true;
  });
  if (valid) s.frames.poseValid++;
  drawOverlay(time());
}
/** Merges one result into a person's pending reading. Returns whether the headline metric was measured. */
function apply(p, m) {
  const o = p.reading; Object.assign(o.why, m.why); Object.assign(o.values, m.values); Object.assign(o.q, m.q);
  for (const k of Object.keys(m.why)) { delete o.values[k]; delete o.q[k]; }
  for (const k of Object.keys(m.values)) delete o.why[k];
  return finite(m.values.headTilt) || finite(m.values.shoulderTilt);
}

const me = () => s.people[0];
/**
 * One row per ROW_INTERVAL, stamped with the time its face frame was taken. Each vision result is written once.
 * Sound for the same instant arrives slightly later, so the row waits for it in `settle`.
 */
function sample(t) {
  for (const k of ['face', 'pose']) {
    const why = states[k] !== 'READY' ? 'model unavailable' : s.interrupted.video ? 'camera interrupted' : null;
    if (why) for (const p of s.people) p.reading.missAll(k, why);
  }
  const round = x => Math.round(x * 1000) / 1000, last = s.waiting[s.waiting.length - 1]?.t ?? s.rows[s.rows.length - 1]?.t ?? -1;
  const at = round(Math.max(last + 0.001, me().faceAt ?? t - 0.05)), row = me().reading.into({ t: at });
  // The shared microphone and person 1 are flat in the row; others are in row.people, each at their own frame time.
  if (s.people.length > 1) row.people = s.people.slice(1).map((p, i) => p.reading.into({ person: i + 2, t: round(p.faceAt ?? at) }));
  for (const p of s.people) { p.reading = new Reading(); p.faceAt = null; }
  s.waiting.push(row);
}
function settle(t, force = false) {
  const silent = s.interrupted.audio || s.ac?.state !== 'running', half = 2048;
  while (s.waiting.length) {
    const row = s.waiting[0], block = silent ? null : s.history?.around(row.t, 2 * half);
    if (!block && !silent && !force && t - row.t < 0.4) return;
    s.waiting.shift(); const audio = new Reading();
    if (silent) audio.missAll('audio', 'microphone interrupted');
    else if (!block) audio.missAll('audio', 'no audio for this moment');
    else {
      const L = level(block), p = L.db === null ? { pitch: null, reason: L.reason } : s.pitch.estimate(block);
      audio.set('db', L.db, 1 - Math.min(0.6, (L.clipped || 0) * 20), 'clipping', L.reason).set('pitch', p.pitch, p.pitch ? p.clarity : 1, 'no clear pitch', p.reason);
    }
    audio.into(row); store(row, t);
  }
}
function store(row, t) {
  s.rows.push(row);
  s.people.forEach((p, i) => {
    const mine = i ? row.people[i - 1] : row; p.rows.push(mine);
    for (const m of METRICS) if (finite(mine[m.key])) {
      p.seen[m.key] = { t, value: mine[m.key], q: mine.q[m.key] };
      p.display[m.key] = m.circular ? mine[m.key] : (p.smooth[m.key] ||= new OneEuro()).next(mine[m.key], mine.t);
    }
    const had = p.calibrator.result; p.calibrator.add(mine);
    if (!had && p.calibrator.result) {
      const c = p.calibrator.counts(); log(`${s.people.length > 1 ? 'P' + (i + 1) + ' b' : 'B'}aseline: ${c.ready} ready, ${c.unstable + c.drifting} not steady, ${c.insufficient} with too little data`);
      emit('calibration', { person: i + 1, metrics: p.calibrator.result });
    }
  });
  const set = s.people.filter(p => p.calibrator.counts().ready > 0);
  calChip.textContent = 'BASELINE: ' + (s.people.length > 1 ? `${set.length}/${s.people.length} PEOPLE` : me().calibrator.result ? me().calibrator.counts().ready + ' READY' : 'MEASURING');
  emit('row', row);
}
/** Delay between each person's mouth and the shared sound. Only meaningful for whoever is making it. */
const lags = () => s.people.map(p => s.level ? estimateLag(s.level.points, p.mouth) : null);

// ---- Display ---------------------------------------------------------------------------------------------
const fixed = (x, d) => { const v = x.toFixed(d); return Number(v) === 0 ? v.replace('-', '') : v; }; // no "-0.00"
const signed = (x, d) => { const v = fixed(x, d); return Number(v) > 0 ? '+' + v : v; };
function showMetric(m, text, note) { const el = tiles[m.key]; el.value.textContent = text ?? '—'; el.note.textContent = note; }
function showMetrics(t) {
  const who = s.people[chosen], latest = who.rows[who.rows.length - 1];
  for (const m of METRICS) {
    const src = m.source === 'audio' ? me() : who, v = src.seen[m.key]; // one microphone for everyone
    if (!v || t - v.t > FRESH_SECONDS) { showMetric(m, null, (m.source === 'audio' ? null : latest?.why?.[m.key]) || src.rows.slice(-8).map(r => r.why?.[m.key]).filter(Boolean).pop() || m.unit); continue; }
    const d = m.source === 'audio' ? null : who.calibrator.delta(m.key, v.value);
    showMetric(m, fixed(src.display[m.key], m.digits), `${m.unit} · conf ${v.q.toFixed(2)}${d === null ? '' : ' · Δ ' + signed(d, m.digits)}`);
    tiles[m.key].tile.style.opacity = String(0.55 + 0.45 * v.q);
  }
  const p = s.scheduler.stats();
  $('hud').textContent = `LIVE / LOCAL · F ${(s.frames.face / Math.max(t, 1)).toFixed(0)}/s ${p.face.costMs}ms · P ${(s.frames.pose / Math.max(t, 1)).toFixed(0)}/s ${p.pose.costMs}ms`;
  $('count').textContent = `${s.rows.length} samples · ${s.windows.length} audio windows${s.pipeline?.gaps ? ` · ${s.pipeline.gaps} audio gaps` : ''}`;
}

const point = p => [(1 - p.x) * overlay.width, p.y * overlay.height]; // the preview is mirrored
function drawPoints(p, links, colour) {
  const ok = i => p[i] && (p[i].visibility ?? 1) >= 0.65;
  ctx.strokeStyle = ctx.fillStyle = colour; ctx.lineWidth = 0.6; ctx.globalAlpha = 0.6; ctx.beginPath();
  for (const [a, b] of links || []) if (ok(a) && ok(b)) { ctx.moveTo(...point(p[a])); ctx.lineTo(...point(p[b])); }
  ctx.stroke(); ctx.globalAlpha = 1;
  for (let i = 0; i < p.length; i++) if (ok(i)) { const [x, y] = point(p[i]); ctx.fillRect(x - 1, y - 1, 2, 2); }
}
function annotate(p, i, j, seen, t, label, colour) {
  if (!seen || t - seen.t > 0.3) return;
  const [ax, ay] = point(p[i]), [bx, by] = point(p[j]);
  ctx.strokeStyle = colour; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
  const x = Math.max(3, Math.min(overlay.width - 145, Math.min(ax, bx))), y = Math.max(22, Math.min(ay, by) - 10);
  ctx.font = 'bold 13px monospace'; ctx.fillStyle = '#071710e8'; ctx.fillRect(x, y - 18, 142, 23); ctx.fillStyle = colour; ctx.fillText(`${label} ${seen.value.toFixed(1)}°`, x + 5, y);
}
function drawOverlay(t) {
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  const solo = s.people.length === 1;
  s.people.forEach((p, i) => {
    const f = p.face, b = p.pose, faceColour = COLOURS[i], bodyColour = solo ? '#78e2e2' : COLOURS[i];
    if (f?.points && t - f.t < 0.4) {
      drawPoints(p.smoother.next(f.points, f.t), models.mesh, faceColour);
      if (solo) annotate(f.points, 33, 263, p.seen.headTilt, t, 'HEAD', faceColour); else tag(f.points[10], `P${i + 1}${p.isUnclear ? ' ?' : ''}`, faceColour);
    } else p.smoother.reset();
    if (b?.points && t - b.t < 0.6) { drawPoints(b.points, BODY_LINES, bodyColour); if (solo) annotate(b.points, 11, 12, p.seen.shoulderTilt, t, 'SHOULDER', bodyColour); }
  });
}
function tag(at, text, colour) {
  const [x, y] = point(at), size = Math.round(overlay.width / 36), top = Math.max(size * 1.4, y - size * 0.4);
  ctx.font = `bold ${size}px monospace`; const wide = ctx.measureText(text).width + size * 0.6;
  ctx.fillStyle = '#071710e8'; ctx.fillRect(x - wide / 2, top - size * 1.1, wide, size * 1.4); ctx.fillStyle = colour; ctx.fillText(text, x - wide / 2 + size * 0.3, top);
}

/** Threshold in use: the slider, raised if this room already scores above it while quiet. */
function limit() {
  const quiet = s.windows.filter(w => w.end <= CALIBRATION_SECONDS + 0.05).map(w => w.score);
  return effectiveThreshold(threshold(), quiet);
}
function render() {
  const th = limit(), scored = s.windows.filter(w => finite(w.score));
  $('thresholdText').textContent = threshold().toFixed(2) + (th.raised ? ` (raised to ${th.value.toFixed(2)} for room noise)` : '');
  $('hits').textContent = scored.length ? scored.filter(w => isHit(w, th.value)).length : '—';
  $('groups').textContent = scored.length ? detectEvents(scored, th.value).length : '—';
  $('comparison').textContent = s.mode === 30 && scored.length
    ? [...new Set([0.2, 0.05, 0.02, 0.01, th.value])].map(x => x.toFixed(2) + ' threshold: ' + compare(scored, x).map(p => `${p.phase} ${p.hits}/${p.n}`).join(' · ')).join('\n') + '\nWindows overlap by half, so these are not independent counts.'
    : 'Run a guided test for phase comparison.';
  if (finished) $('summary').textContent = report();
}
const events = () => corroborateGroup(detectEvents(s.windows, limit().value), s.people.map(p => ({ rows: p.rows, baseline: p.calibrator.result })));
const pct = x => x === null ? '—' : Math.round(100 * x) + '%';
function report() {
  const e = events(), group = s.people.length > 1, top = o => Object.entries(o).sort((a, b) => b[1] - a[1])[0]?.[0];
  const line = m => m.median === null ? `${m.name}: Unavailable${top(m.missing) ? ' — ' + top(m.missing) : ''}`
    : `${m.name}: ${m.median.toFixed(2)} ${m.unit}${m.spread === null ? '' : ' ±' + m.spread.toFixed(2)} (${m.n} samples, ${pct(m.coverage)} coverage, conf ${m.confidence.toFixed(2)})`;
  const source = Object.fromEntries(METRICS.map(m => [m.key, m.source])), moved = x => x.people.filter(p => p.face).map(p => 'P' + p.person).join(', ');
  return [
    ...(group ? [`People: ${s.people.length}`] : []),
    'Audio model: ' + (s.preflight ? 'ready' : 'UNAVAILABLE') + ' · capture ' + (s.settings.capture || 'not started'),
    `Microphone blocks: ${s.blocks} · no-signal ${s.silentBlocks} · clipped ${s.clippedBlocks} · gaps ${s.pipeline?.gaps ?? 0}`,
    'Peak level: ' + (s.peak === null ? 'Unavailable' : s.peak.toFixed(1) + ' dBFS'),
    `Audio windows: ${s.windows.length} · skipped ${s.skipped || 0}`,
    `Valid face frames: ${s.frames.faceValid}/${s.frames.face} · body ${s.frames.poseValid}/${s.frames.pose}`,
    `Room noise ${s.noise ? 'removed before scoring laughter' : 'not learned'} · picture-to-result delay ${s.visionDelay.length ? Math.round(1000 * median(s.visionDelay)) + ' ms' : '—'}`,
    ...lags().map((l, i) => l ? `Mouth-to-sound offset${group ? ' P' + (i + 1) : ''}: ${Math.round(l.seconds * 1000)} ms (match ${l.strength.toFixed(2)})` : null).filter(Boolean),
    `Frames withheld (${group ? 'more people than agreed' : 'possible second person'}): ${s.guard.total}`,
    'Self-marked laughs: ' + s.marks.length, '',
    'Candidate laughter events (not confirmed): ' + e.length,
    ...e.slice(0, 20).map(x => `  ${x.start.toFixed(1)}–${x.end.toFixed(1)} s · peak ${x.peak.toFixed(2)} · ${x.evidence}${x.face === null ? ' (face not measured)' : group && x.face ? ` (face moved: ${moved(x)})` : ''}`),
    ...(group && e.length ? ['  One microphone hears everyone: face movement does not prove who laughed.'] : []),
    ...(group ? ['', 'Shared audio', ...summarise(s.rows).filter(m => source[m.key] === 'audio').map(line)] : []),
    ...s.people.flatMap((p, i) => {
      const c = p.calibrator.counts();
      return ['', ...(group ? [`Person ${i + 1}`] : []), `Baseline metrics: ${c.ready} ready, ${c.unstable + c.drifting} not steady, ${c.insufficient} insufficient${p.late ? ' (measured late, may not be neutral)' : ''}`,
        ...(group && p.unclear ? [`Results withheld while overlapping: ${p.unclear}${p.mixUps.length ? ' · may have swapped at ' + p.mixUps.map(x => x.toFixed(0) + ' s').join(', ') : ''}`] : []), ...summarise(p.rows).filter(m => !group || source[m.key] !== 'audio').map(line)];
    }),
  ].join('\n');
}

function paint() {
  const W = plot.width, H = plot.height; g.clearRect(0, 0, W, H); g.strokeStyle = '#264439'; g.lineWidth = 1;
  for (let y = 0; y < H; y += 26) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
  const end = s.rows.length ? s.rows[s.rows.length - 1].t : 30, begin = Math.max(0, end - 30), x = t => (t - begin) / 30 * W;
  if (begin < CALIBRATION_SECONDS && s.rows.length) { g.fillStyle = '#78e2e214'; g.fillRect(x(begin), 0, x(CALIBRATION_SECONDS) - x(begin), H); }
  g.fillStyle = '#e8ce7138';
  for (const e of detectEvents(s.windows, limit().value)) if (e.end >= begin) g.fillRect(x(Math.max(begin, e.start)), 0, Math.max(1, x(e.end) - x(Math.max(begin, e.start))), H);
  for (const [k, colour, fn, rows] of [['db', '#8affad', n => -n / 100 * (H - 2), s.rows], ['mouthOpen', '#78e2e2', n => H - 2 - n * 400, (s.people[chosen] || me()).rows]]) {
    let i = rows.length; while (i > 0 && rows[i - 1].t >= begin) i--;
    g.strokeStyle = colour; g.lineWidth = 2; g.beginPath(); let last = null;
    for (let j = i; j < rows.length; j++) {
      const r = rows[j]; if (!finite(r[k])) { if (r.why?.[k]) last = null; continue; } // a gap stays a gap
      const y = Math.max(0, Math.min(H - 1, fn(r[k])));
      if (last !== null && r.t - last < 0.5) g.lineTo(x(r.t), y); else g.moveTo(x(r.t), y);
      last = r.t;
    }
    g.stroke();
  }
}

// ---- Stop and export -------------------------------------------------------------------------------------
function stop(reason = 'Stopped') {
  if (!active && !pending) return;
  ++token; active = pending = false; cancelAnimationFrame(s.raf);
  if (s.vfc) video.cancelVideoFrameCallback?.(s.vfc);
  for (const n of s.nodes) { if (n.port) n.port.onmessage = null; if ('onaudioprocess' in n) n.onaudioprocess = null; try { n.disconnect(); } catch { /* not connected */ } }
  settle(time(), true); s.nodes = [];
  s.stream?.getTracks().forEach(t => { t.onended = t.onmute = t.onunmute = null; t.stop(); }); s.stream = null;
  if (s.ac) { s.ac.onstatechange = null; s.ac.close().catch(() => {}); s.ac = null; }
  s.wake?.release?.().catch?.(() => {}); s.wake = null;
  video.pause(); video.srcObject = null; video.hidden = overlay.hidden = true; $('placeholder').hidden = false; ctx.clearRect(0, 0, overlay.width, overlay.height);
  for (const p of s.people) p.calibrator.finish();
  if (s.people.length > 1) clearConsent(); // the next group may be different people
  finished = s.startedAt > 0; // a scan that never began has nothing to report
  $('hud').textContent = 'OFFLINE'; $('cue').textContent = reason; status(reason + '. Camera and microphone off.');
  render(); paint(); controls(); emit('state', { ...states, stopped: reason });
}
function exportReport() {
  if (!finished) return;
  const n = x => finite(x) ? Math.round(x * 1e4) / 1e4 : x, th = limit();
  const data = {
    version: VERSION, runtime: { audio: AUDIO_RUNTIME, vision: VISION_RUNTIME }, mode: s.mode, complete: s.complete,
    promptsFollowed: s.mode === 30 ? $('followed').checked : null, validated: false,
    conventions: 'Yaw + = subject\'s left, pitch + = chin up, roll + = toward subject\'s left shoulder. Missing keys were not measured; see why.',
    threshold: { chosen: threshold(), used: th.value, raisedForRoomNoise: th.raised }, states, capture: s.settings,
    audio: { blocks: s.blocks, silentBlocks: s.silentBlocks, clippedBlocks: s.clippedBlocks, gaps: s.pipeline?.gaps ?? 0, peakDbfs: s.peak, skippedWindows: s.skipped || 0, noiseLearned: !!s.noise },
    frames: s.frames, withheldFrames: s.guard.total, performance: { ...s.scheduler.stats(), pictureToResultMs: s.visionDelay.length ? 1000 * median(s.visionDelay) : null }, frameClock: s.clockSource,
    people: s.people.map((p, i) => ({ person: i + 1, calibration: p.calibrator.result, baselineLate: p.late, restarts: p.restarts, overlappingFrames: p.unclear, possibleSwaps: p.mixUps, mouthToSound: s.level ? estimateLag(s.level.points, p.mouth) : null, summary: summarise(p.rows).filter(m => m.key !== 'db' && m.key !== 'pitch') })),
    sharedAudio: summarise(s.rows).filter(m => m.key === 'db' || m.key === 'pitch'), events: events(), phaseComparison: s.mode === 30 ? compare(s.windows, th.value) : null, marks: s.marks, windows: s.windows, rows: s.rows, errors: s.errors,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, (k, v) => typeof v === 'number' ? n(v) : v)], { type: 'application/json' })), a = document.createElement('a');
  a.href = url; a.download = 'mixed-signals-v07.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$('start').onclick = start; $('stop').onclick = () => stop(); $('export').onclick = exportReport;
$('threshold').oninput = () => { render(); paint(); };
$('mark').onclick = () => { if (active) s.marks.push({ t: time(), label: 'Self-marked laugh' }); };
for (const b of boxes) b.onchange = () => { if (!b.checked && boxes.indexOf(b) < s.people.length) stop('Consent withdrawn'); controls(); };
document.addEventListener('visibilitychange', () => { if (document.hidden) stop('Page hidden'); });
window.addEventListener('pagehide', () => { stop('Page closed'); closeModels(); });
$('threshold').value = DEFAULT_THRESHOLD; render();
// Lets the dashboard offer a "set neutral now" button.
document.addEventListener('ms:recalibrate', () => { if (active) s.people.forEach((_, i) => restart(i, time(), 'new neutral requested')); });
setCount(1); buildTabs(); paint();
