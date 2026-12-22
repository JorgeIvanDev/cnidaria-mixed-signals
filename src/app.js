// Capture, inference and page wiring. All measurement logic lives in ./engine and is tested without a browser.
// Dashboards should listen for the ms:* events below rather than edit this file.
import { METRICS, Reading, summarise } from './engine/measurement.js';
import { measureFace } from './engine/face.js';
import { measurePose, PersonGuard, samePerson } from './engine/pose.js';
import { AudioPipeline, PitchTracker, level, readScores, rhythm } from './engine/audio.js';
import { compare, corroborateGroup, detectEvents, effectiveThreshold, phaseAt, phaseOf } from './engine/laughter.js';
import { MAX_PEOPLE, PeopleTracker, matchBodies } from './engine/people.js';
import { Calibrator } from './engine/calibration.js';
import { Scheduler } from './engine/scheduler.js';
import { LandmarkSmoother, OneEuro, finite } from './engine/math.js';

const VERSION = '0.7.1-engine';
const AUDIO_RUNTIME = '0.10.22-rc.20250304', VISION_RUNTIME = '0.10.21';
const AUDIO_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@' + AUDIO_RUNTIME;
const VISION_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + VISION_RUNTIME;
const MODELS = 'https://storage.googleapis.com/mediapipe-models/';
const CALIBRATION_SECONDS = 5, ROW_INTERVAL = 0.1, FRESH_SECONDS = 0.8;

const $ = id => document.getElementById(id);
const video = $('v'), overlay = $('overlay'), ctx = overlay.getContext('2d'), plot = $('plot'), g = plot.getContext('2d');
const emit = (name, detail) => document.dispatchEvent(new CustomEvent('ms:' + name, { detail }));
const withTimeout = (promise, ms, message) => { let id; return Promise.race([promise, new Promise((_, no) => { id = setTimeout(() => no(Error(message)), ms); })]).finally(() => clearTimeout(id)); };

// ---- State -----------------------------------------------------------------------------------------------
// `token` invalidates every async continuation from an earlier start().
let mode = 30, count = 1, chosen = 0, token = 0, active = false, pending = false, finished = false, s = null;
// Models outlive a scan: reloading them on every start is slow and grows WebAssembly memory on phones.
const models = { audio: null, face: null, pose: null, faceLines: [], poseLines: [], capacity: 2 };
let loadingAudio = null, loadingVision = null;
const states = { face: 'OFF', pose: 'OFF', audio: 'OFF' };

const newPerson = () => ({
  rows: [], calibrator: new Calibrator({ to: CALIBRATION_SECONDS }), late: false, restarts: 0, unclear: 0,
  smoother: new LandmarkSmoother(), smooth: {}, display: {}, seen: {}, face: null, pose: null, reading: new Reading(),
});
const newSession = () => ({
  people: Array.from({ length: count }, newPerson), tracker: new PeopleTracker(count),
  mode, startedAt: 0, complete: false, rows: [], windows: [], marks: [], logs: [], errors: [],
  stream: null, ac: null, nodes: [], analyser: null, buffer: null, pipeline: null, pitch: null, settings: {},
  blocks: 0, peak: null, clippedBlocks: 0, silentBlocks: 0, preflight: false, audioFailures: 0,
  scheduler: new Scheduler(), guard: new PersonGuard(),
  frames: { camera: 0, face: 0, faceValid: 0, pose: 0, poseValid: 0 }, frameReady: false, lastVideoTime: -1,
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
async function createVision() {
  if (!models.face && !models.pose) models.capacity = 2;
  const m = await import(VISION_CDN + '/+esm'), files = await m.FilesetResolver.forVisionTasks(VISION_CDN + '/wasm');
  const wanted = [
    ['face', () => m.FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: MODELS + 'face_landmarker/face_landmarker/float16/1/face_landmarker.task' }, runningMode: 'VIDEO', numFaces: models.capacity, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true })],
    ['pose', () => m.PoseLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: MODELS + 'pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task' }, runningMode: 'VIDEO', numPoses: models.capacity })],
  ].filter(([k]) => !models[k]);
  const r = await Promise.allSettled(wanted.map(([, make]) => make())), errors = {};
  r.forEach((x, i) => { const k = wanted[i][0]; if (x.status === 'fulfilled') models[k] = x.value; else errors[k] = x.reason; });
  models.faceLines = m.FaceLandmarker.FACE_LANDMARKS_TESSELATION || []; models.poseLines = m.PoseLandmarker.POSE_CONNECTIONS || [];
  return errors;
}
/** Look for one person more than agreed, so an extra person can be noticed. */
async function setCapacity(n) {
  if (models.capacity === n) return;
  await models.face?.setOptions({ numFaces: n }); await models.pose?.setOptions({ numPoses: n }); models.capacity = n;
}
/** Loads are shared between scans, so stopping during a download does not waste it. */
async function loadModels(id) {
  setState('audio', 'LOADING'); setState('face', 'LOADING'); setState('pose', 'LOADING');
  try {
    if (!models.audio) await (loadingAudio ||= createAudio().finally(() => { loadingAudio = null; }));
    if (id !== token) return;
    s.preflight = true; setState('audio', 'READY'); log('Audio model ready · ' + AUDIO_RUNTIME);
  } catch (e) { if (id !== token) return; setState('audio', 'FAILED'); fail('Audio initialization', e); }
  let errors = {};
  try { if (!models.face || !models.pose) errors = await (loadingVision ||= createVision().finally(() => { loadingVision = null; })); }
  catch (e) { errors = { face: e, pose: e }; }
  if (id !== token) return;
  try { await setCapacity(s.people.length + 1); }
  catch (e) { models.capacity = 0; for (const k of ['face', 'pose']) { try { models[k]?.close(); } catch { /* already closed */ } models[k] = null; errors[k] = e; } }
  if (id !== token) return;
  for (const k of ['face', 'pose']) if (models[k]) { setState(k, 'READY'); log(k + ' model ready'); } else { setState(k, 'FAILED'); fail(k + ' initialization', errors[k]); }
}
function closeModels() { for (const k of ['audio', 'face', 'pose']) { try { models[k]?.close(); } catch { /* already closed */ } models[k] = null; } }

// ---- Capture ---------------------------------------------------------------------------------------------
async function start() {
  if (active || pending || !allAgreed()) return;
  reset(); pending = true; const id = ++token, me = s; controls(); status('Requesting devices…');
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    me.ac = new AC(); me.ac.resume().catch(() => {}); // must begin inside the tap for iOS
    // Voice processing would suppress laughter as noise and rescale loudness, so ask for the raw microphone.
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', ...(me.people.length > 1 ? { width: { ideal: 1280 }, height: { ideal: 720 } } : { width: { ideal: 640 }, height: { ideal: 480 } }), frameRate: { ideal: 30 } },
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
    status('Loading audio and vision models…');
    let timer; await Promise.race([loadModels(id), new Promise(r => { timer = setTimeout(r, 25000); })]); clearTimeout(timer);
    if (id !== token) return;
    pending = false; active = true; me.startedAt = performance.now(); $('hud').textContent = 'LIVE / LOCAL'; status('Scan active.');
    controls(); watchFrames(id); keepAwake(id); me.raf = requestAnimationFrame(tick);
  } catch (e) { if (id === token) { fail('Startup', e); stop('Unable to start'); } }
}

async function connectAudio(me, id) {
  const ac = me.ac, src = ac.createMediaStreamSource(me.stream), an = ac.createAnalyser(), mute = ac.createGain();
  an.fftSize = 4096; mute.gain.value = 0; src.connect(an); mute.connect(ac.destination);
  me.analyser = an; me.buffer = new Float32Array(an.fftSize); me.pitch = new PitchTracker(ac.sampleRate); me.nodes.push(src, an, mute);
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
  if (states.audio !== 'READY' || !models.audio) return;
  // After a stall several windows can arrive together; classify the newest and leave the rest unmeasured.
  if (ready.length > 2) { s.skipped = (s.skipped || 0) + ready.length - 2; ready.splice(0, ready.length - 2); }
  for (const w of ready) {
    if (w.start < -0.05 || w.end > s.mode + 0.05 || level(w.samples).db === null) continue;
    try {
      const r = readScores(models.audio.classify(w.samples, 16000)); s.audioFailures = 0;
      if (!r) continue;
      const row = { ...r, start: Math.max(0, w.start), end: w.end, rhythm: rhythm(w.samples), phase: s.mode === 30 ? phaseOf(Math.max(0, w.start), w.end) : null };
      s.windows.push(row); $('score').textContent = r.score === null ? '—' : r.score.toFixed(3); $('top').textContent = r.top; emit('audio', row);
    } catch (e) { fail('Audio inference', e); if (++s.audioFailures >= 3) { setState('audio', 'FAILED'); return; } }
  }
}

/** Counts real camera frames. V0.5 counted one frame many times. */
function watchFrames(id) {
  if (!video.requestVideoFrameCallback) return;
  const next = () => { if (id !== token) return; s.frames.camera++; s.frameReady = true; s.vfc = video.requestVideoFrameCallback(next); };
  s.vfc = video.requestVideoFrameCallback(next);
}
function newFrame() {
  if (video.readyState < 2 || s.interrupted.video) return false;
  if (video.requestVideoFrameCallback) return s.frameReady;
  if (video.currentTime !== s.lastVideoTime) { s.lastVideoTime = video.currentTime; s.frames.camera++; s.frameReady = true; }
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
  if (newFrame()) infer(t);
  if (!active) return; // the person guard may have ended the scan
  if (t - s.lastRow >= ROW_INTERVAL) { s.lastRow = t; sample(t); }
  if (t - s.lastUi >= 0.5) { s.lastUi = t; showMetrics(t); render(); paint(); }
  s.raf = requestAnimationFrame(tick);
}

function infer(t) {
  for (const k of ['face', 'pose']) s.scheduler.get(k).enabled = states[k] === 'READY';
  const now = performance.now(), kind = s.scheduler.next(now);
  if (!kind) return;
  s.frameReady = false;
  if (overlay.width !== video.videoWidth || overlay.height !== video.videoHeight) { overlay.width = video.videoWidth; overlay.height = video.videoHeight; }
  let r;
  try { r = models[kind].detectForVideo(video, now); s.scheduler.done(kind, now, performance.now() - now); }
  catch (e) { fail(kind + ' inference', e); for (const p of s.people) p.reading.missAll(kind, 'model error'); if (s.scheduler.failed(kind, now)) setState(kind, 'FAILED'); return; }
  const found = (kind === 'face' ? r.faceLandmarks : r.landmarks) || [], solo = s.people.length === 1, extra = solo ? 'possible second person' : 'more people than agreed';
  s.frames[kind]++;
  const recent = (p, k) => p[k] && t - p[k].t < 0.4 ? p[k].points : null, me = s.people[0], one = found.length === 1 ? found[0] : null, paired = solo ? recent(me, kind === 'face' ? 'pose' : 'face') : null;
  const mismatch = one && paired && samePerson(kind === 'face' ? one : paired, kind === 'face' ? paired : one) === false;
  const verdict = s.guard.check(found.length > s.people.length || mismatch, t);
  if (verdict === 'stop') { stop(solo ? 'Possible second person detected' : 'More people in view than agreed'); return; }
  if (verdict === 'withhold') {
    // Discard this reading for everyone: we cannot tell whose measurements they would be.
    for (const p of s.people) { p.reading.missAll('face', extra).missAll('pose', extra); p.face = p.pose = null; p.seen = {}; } drawOverlay(t); return;
  }
  const w = overlay.width, h = overlay.height;
  let valid = false;
  if (kind === 'face') s.tracker.assign(found, t, w / h).forEach((a, i) => {
    const p = s.people[i], points = a.face < 0 ? null : found[a.face];
    if (points && ((a.first && t > 2) || a.restart)) { // arrived late, or possibly someone else came back
      p.calibrator = new Calibrator({ from: t + 0.5, to: t + CALIBRATION_SECONDS }); p.late = true; p.smooth = {};
      if (a.restart) { p.restarts++; log(`P${i + 1} returned; measuring a new baseline`); }
    }
    p.face = { t, points }; p.isUnclear = a.unclear;
    if (a.unclear) { p.unclear++; p.pose = null; p.seen = {}; p.reading.missAll('face', 'people overlapping').missAll('pose', 'people overlapping'); return; }
    if (apply(p, measureFace(points, w, h, r.faceBlendshapes?.[a.face]?.categories, r.facialTransformationMatrixes?.[a.face]))) valid = true;
  });
  else {
    const match = solo ? [found.length ? 0 : -1] : matchBodies(s.people.map(p => recent(p, 'face')), found);
    match.forEach((j, i) => {
      const p = s.people[i], points = j < 0 ? null : found[j];
      if (p.isUnclear && !solo) return;
      p.pose = { t, points }; if (apply(p, measurePose(points, w, h, r.worldLandmarks?.[j]))) valid = true;
    });
  }
  if (valid) s.frames[kind + 'Valid']++;
  drawOverlay(t);
}
/** Merges one result into a person's pending reading. Returns whether the headline metric was measured. */
function apply(p, m) {
  const o = p.reading; Object.assign(o.why, m.why); Object.assign(o.values, m.values); Object.assign(o.q, m.q);
  for (const k of Object.keys(m.why)) { delete o.values[k]; delete o.q[k]; }
  for (const k of Object.keys(m.values)) delete o.why[k];
  return finite(m.values.headTilt) || finite(m.values.shoulderTilt);
}

const me = () => s.people[0];
/** One row per ROW_INTERVAL. Each vision result is written once, so slow inference never inflates sample counts. */
function sample(t) {
  for (const k of ['face', 'pose']) {
    const why = states[k] !== 'READY' ? 'model unavailable' : s.interrupted.video ? 'camera interrupted' : null;
    if (why) for (const p of s.people) p.reading.missAll(k, why);
  }
  // The shared microphone and person 1 are flat in the row; others are in row.people.
  const at = Math.round(t * 1000) / 1000, row = s.people[0].reading.into({ t: at });
  if (s.people.length > 1) row.people = s.people.slice(1).map((p, i) => p.reading.into({ person: i + 2, t: at }));
  for (const p of s.people) p.reading = new Reading();
  const audio = new Reading();
  if (s.interrupted.audio || s.ac?.state !== 'running') audio.missAll('audio', 'microphone interrupted');
  else {
    s.analyser.getFloatTimeDomainData(s.buffer);
    const L = level(s.buffer), p = L.db === null ? { pitch: null, reason: L.reason } : s.pitch.estimate(s.buffer);
    audio.set('db', L.db, 1 - Math.min(0.6, (L.clipped || 0) * 20), 'clipping', L.reason).set('pitch', p.pitch, p.pitch ? p.clarity : 1, 'no clear pitch', p.reason);
  }
  audio.into(row);
  s.rows.push(row);
  s.people.forEach((p, i) => {
    const mine = i ? row.people[i - 1] : row; p.rows.push(mine);
    for (const m of METRICS) if (finite(mine[m.key])) {
      p.seen[m.key] = { t, value: mine[m.key], q: mine.q[m.key] };
      p.display[m.key] = m.circular ? mine[m.key] : (p.smooth[m.key] ||= new OneEuro()).next(mine[m.key], t);
    }
    const had = p.calibrator.result; p.calibrator.add(mine);
    if (!had && p.calibrator.result) {
      const c = p.calibrator.counts(); log(`${s.people.length > 1 ? 'P' + (i + 1) + ' b' : 'B'}aseline: ${c.ready} ready, ${c.unstable} unstable, ${c.insufficient} with too little data`);
      emit('calibration', { person: i + 1, metrics: p.calibrator.result });
    }
  });
  const set = s.people.filter(p => p.calibrator.counts().ready > 0);
  calChip.textContent = 'BASELINE: ' + (s.people.length > 1 ? `${set.length}/${s.people.length} PEOPLE` : me().calibrator.result ? me().calibrator.counts().ready + ' READY' : 'MEASURING');
  emit('row', row);
}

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
  for (const l of links) if (ok(l.start) && ok(l.end)) { ctx.moveTo(...point(p[l.start])); ctx.lineTo(...point(p[l.end])); }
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
      drawPoints(p.smoother.next(f.points, f.t), models.faceLines, faceColour);
      if (solo) annotate(f.points, 33, 263, p.seen.headTilt, t, 'HEAD', faceColour); else tag(f.points[10], `P${i + 1}${p.isUnclear ? ' ?' : ''}`, faceColour);
    } else p.smoother.reset();
    if (b?.points && t - b.t < 0.6) { drawPoints(b.points, models.poseLines, bodyColour); if (solo) annotate(b.points, 11, 12, p.seen.shoulderTilt, t, 'SHOULDER', bodyColour); }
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
  $('hits').textContent = scored.length ? scored.filter(w => w.score >= th.value).length : '—';
  $('groups').textContent = scored.length ? detectEvents(scored, th.value).length : '—';
  $('comparison').textContent = s.mode === 30 && scored.length
    ? [...new Set([0.42, 0.2, 0.1, 0.05, th.value])].map(x => x.toFixed(2) + ' threshold: ' + compare(scored, x).map(p => `${p.phase} ${p.hits}/${p.n}`).join(' · ')).join('\n') + '\nWindows overlap by half, so these are not independent counts.'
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
    `Frames withheld (${group ? 'more people than agreed' : 'possible second person'}): ${s.guard.total}`,
    'Self-marked laughs: ' + s.marks.length, '',
    'Candidate laughter events (not confirmed): ' + e.length,
    ...e.slice(0, 20).map(x => `  ${x.start.toFixed(1)}–${x.end.toFixed(1)} s · peak ${x.peak.toFixed(2)} · ${x.evidence}${x.face === null ? ' (face not measured)' : group && x.face ? ` (face moved: ${moved(x)})` : ''}`),
    ...(group && e.length ? ['  One microphone hears everyone: face movement does not prove who laughed.'] : []),
    ...(group ? ['', 'Shared audio', ...summarise(s.rows).filter(m => source[m.key] === 'audio').map(line)] : []),
    ...s.people.flatMap((p, i) => {
      const c = p.calibrator.counts();
      return ['', ...(group ? [`Person ${i + 1}`] : []), `Baseline metrics: ${c.ready} ready, ${c.unstable} unstable, ${c.insufficient} insufficient${p.late ? ' (measured late, may not be neutral)' : ''}`,
        ...(group && p.unclear ? [`Face frames withheld while overlapping: ${p.unclear}`] : []), ...summarise(p.rows).filter(m => !group || source[m.key] !== 'audio').map(line)];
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
  s.nodes = []; s.analyser = s.buffer = null;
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
    audio: { blocks: s.blocks, silentBlocks: s.silentBlocks, clippedBlocks: s.clippedBlocks, gaps: s.pipeline?.gaps ?? 0, peakDbfs: s.peak, skippedWindows: s.skipped || 0 },
    frames: s.frames, withheldFrames: s.guard.total, performance: s.scheduler.stats(),
    people: s.people.map((p, i) => ({ person: i + 1, calibration: p.calibrator.result, baselineLate: p.late, restarts: p.restarts, overlappingFrames: p.unclear, summary: summarise(p.rows).filter(m => m.key !== 'db' && m.key !== 'pitch') })),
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
setCount(1); buildTabs(); paint();
