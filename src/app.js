// Capture, inference and page wiring. All measurement logic lives in ./engine and is tested without a browser.
// Dashboards should listen for the ms:* events below rather than edit this file.
import { METRICS, Reading, summarise } from './engine/measurement.js';
import { measureFace } from './engine/face.js';
import { measurePose, PersonGuard, samePerson } from './engine/pose.js';
import { AudioPipeline, PitchTracker, level, readScores, rhythm } from './engine/audio.js';
import { compare, corroborate, detectEvents, effectiveThreshold, phaseAt, phaseOf } from './engine/laughter.js';
import { Calibrator } from './engine/calibration.js';
import { Scheduler } from './engine/scheduler.js';
import { LandmarkSmoother, OneEuro, finite } from './engine/math.js';

const VERSION = '0.7.0-engine';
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
let mode = 30, token = 0, active = false, pending = false, finished = false, s = null;
// Models outlive a scan: reloading them on every start is slow and grows WebAssembly memory on phones.
const models = { audio: null, face: null, pose: null, faceLines: [], poseLines: [] };
let loadingAudio = null, loadingVision = null;
const states = { face: 'OFF', pose: 'OFF', audio: 'OFF' };

const newSession = () => ({
  mode, startedAt: 0, complete: false, rows: [], windows: [], marks: [], logs: [], errors: [],
  stream: null, ac: null, nodes: [], analyser: null, buffer: null, pipeline: null, pitch: null, settings: {},
  blocks: 0, peak: null, clippedBlocks: 0, silentBlocks: 0, preflight: false, audioFailures: 0,
  calibrator: new Calibrator({ to: CALIBRATION_SECONDS }), scheduler: new Scheduler(), guard: new PersonGuard(),
  smoother: new LandmarkSmoother(), display: {}, seen: {}, last: {}, reading: new Reading(),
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
const MODES = [['cal', 30], ['quick', 60], ['long', 1800]];
function controls() {
  const busy = active || pending;
  $('start').disabled = busy || !$('consent').checked; $('stop').disabled = !busy;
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
const calChip = document.createElement('span'); calChip.id = 'calState'; calChip.textContent = 'BASELINE: OFF'; $('audioState').after(calChip);

function reset() {
  s = newSession(); finished = false;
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
  const m = await import(VISION_CDN + '/+esm'), files = await m.FilesetResolver.forVisionTasks(VISION_CDN + '/wasm');
  const wanted = [
    ['face', () => m.FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: MODELS + 'face_landmarker/face_landmarker/float16/1/face_landmarker.task' }, runningMode: 'VIDEO', numFaces: 2, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true })],
    ['pose', () => m.PoseLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: MODELS + 'pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task' }, runningMode: 'VIDEO', numPoses: 2 })],
  ].filter(([k]) => !models[k]);
  const r = await Promise.allSettled(wanted.map(([, make]) => make())), errors = {};
  r.forEach((x, i) => { const k = wanted[i][0]; if (x.status === 'fulfilled') models[k] = x.value; else errors[k] = x.reason; });
  models.faceLines = m.FaceLandmarker.FACE_LANDMARKS_TESSELATION || []; models.poseLines = m.PoseLandmarker.POSE_CONNECTIONS || [];
  return errors;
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
  for (const k of ['face', 'pose']) if (models[k]) { setState(k, 'READY'); log(k + ' model ready'); } else { setState(k, 'FAILED'); fail(k + ' initialization', errors[k]); }
}
function closeModels() { for (const k of ['audio', 'face', 'pose']) { try { models[k]?.close(); } catch { /* already closed */ } models[k] = null; } }

// ---- Capture ---------------------------------------------------------------------------------------------
async function start() {
  if (active || pending || !$('consent').checked) return;
  reset(); pending = true; const id = ++token, me = s; controls(); status('Requesting devices…');
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    me.ac = new AC(); me.ac.resume().catch(() => {}); // must begin inside the tap for iOS
    // Voice processing would suppress laughter as noise and rescale loudness, so ask for the raw microphone.
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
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
  catch (e) { fail(kind + ' inference', e); s.reading.missAll(kind, 'model error'); if (s.scheduler.failed(kind, now)) setState(kind, 'FAILED'); return; }
  const found = (kind === 'face' ? r.faceLandmarks : r.landmarks) || [], one = found.length === 1 ? found[0] : null;
  s.frames[kind]++; s.last[kind] = { t, points: one };
  const other = s.last[kind === 'face' ? 'pose' : 'face'], paired = other && t - other.t < 0.3 ? other.points : null;
  const mismatch = one && paired && samePerson(kind === 'face' ? one : paired, kind === 'face' ? paired : one) === false;
  const verdict = s.guard.check(found.length > 1 || mismatch, t);
  if (verdict === 'stop') { stop('Possible second person detected'); return; }
  if (verdict === 'withhold') {
    // Discard this reading for both models: we cannot tell whose measurements they would be.
    s.reading.missAll('face', 'possible second person').missAll('pose', 'possible second person'); s.last = {}; s.seen = {}; drawOverlay(t); return;
  }
  const w = overlay.width, h = overlay.height;
  const m = kind === 'face' ? measureFace(one, w, h, r.faceBlendshapes?.[0]?.categories, r.facialTransformationMatrixes?.[0]) : measurePose(one, w, h, r.worldLandmarks?.[0]);
  if (finite(m.values[kind === 'face' ? 'headTilt' : 'shoulderTilt'])) s.frames[kind + 'Valid']++;
  Object.assign(s.reading.why, m.why); Object.assign(s.reading.values, m.values); Object.assign(s.reading.q, m.q);
  for (const k of Object.keys(m.why)) { delete s.reading.values[k]; delete s.reading.q[k]; }
  for (const k of Object.keys(m.values)) delete s.reading.why[k];
  drawOverlay(t);
}

/** One row per ROW_INTERVAL. Each vision result is written once, so slow inference never inflates sample counts. */
function sample(t) {
  for (const k of ['face', 'pose']) {
    if (states[k] !== 'READY') s.reading.missAll(k, 'model unavailable');
    else if (s.interrupted.video) s.reading.missAll(k, 'camera interrupted');
  }
  const row = s.reading.into({ t: Math.round(t * 1000) / 1000 }); s.reading = new Reading();
  const audio = new Reading();
  if (s.interrupted.audio || s.ac?.state !== 'running') audio.missAll('audio', 'microphone interrupted');
  else {
    s.analyser.getFloatTimeDomainData(s.buffer);
    const L = level(s.buffer), p = L.db === null ? { pitch: null, reason: L.reason } : s.pitch.estimate(s.buffer);
    audio.set('db', L.db, 1 - Math.min(0.6, (L.clipped || 0) * 20), 'clipping', L.reason).set('pitch', p.pitch, p.pitch ? p.clarity : 1, 'no clear pitch', p.reason);
  }
  audio.into(row);
  s.rows.push(row);
  for (const m of METRICS) if (finite(row[m.key])) {
    s.seen[m.key] = { t, value: row[m.key], q: row.q[m.key] };
    s.display[m.key] = m.circular ? row[m.key] : (s.smooth ||= {}, s.smooth[m.key] ||= new OneEuro()).next(row[m.key], t);
  }
  const had = s.calibrator.result; s.calibrator.add(row);
  if (!had && s.calibrator.result) {
    const c = s.calibrator.counts(); calChip.textContent = `BASELINE: ${c.ready} READY`; log(`Baseline: ${c.ready} ready, ${c.unstable} unstable, ${c.insufficient} with too little data`); emit('calibration', s.calibrator.result);
  } else if (!had) calChip.textContent = 'BASELINE: MEASURING';
  emit('row', row);
}

// ---- Display ---------------------------------------------------------------------------------------------
const fixed = (x, d) => { const v = x.toFixed(d); return Number(v) === 0 ? v.replace('-', '') : v; }; // no "-0.00"
const signed = (x, d) => { const v = fixed(x, d); return Number(v) > 0 ? '+' + v : v; };
function showMetric(m, text, note) { const el = tiles[m.key]; el.value.textContent = text ?? '—'; el.note.textContent = note; }
function showMetrics(t) {
  const latest = s.rows[s.rows.length - 1];
  for (const m of METRICS) {
    const v = s.seen[m.key];
    if (!v || t - v.t > FRESH_SECONDS) { showMetric(m, null, latest?.why?.[m.key] || s.rows.slice(-8).map(r => r.why?.[m.key]).filter(Boolean).pop() || m.unit); continue; }
    const d = m.source === 'audio' ? null : s.calibrator.delta(m.key, v.value);
    showMetric(m, fixed(s.display[m.key], m.digits), `${m.unit} · conf ${v.q.toFixed(2)}${d === null ? '' : ' · Δ ' + signed(d, m.digits)}`);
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
  const f = s.last.face, p = s.last.pose;
  if (f?.points && t - f.t < 0.4) { drawPoints(s.smoother.next(f.points, f.t), models.faceLines, '#8affad'); annotate(f.points, 33, 263, s.seen.headTilt, t, 'HEAD', '#8affad'); } else s.smoother.reset();
  if (p?.points && t - p.t < 0.6) { drawPoints(p.points, models.poseLines, '#78e2e2'); annotate(p.points, 11, 12, s.seen.shoulderTilt, t, 'SHOULDER', '#78e2e2'); }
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
const events = () => corroborate(detectEvents(s.windows, limit().value), s.rows, s.calibrator.result);
const pct = x => x === null ? '—' : Math.round(100 * x) + '%';
function report() {
  const e = events(), c = s.calibrator.counts(), top = o => Object.entries(o).sort((a, b) => b[1] - a[1])[0]?.[0];
  return [
    'Audio model: ' + (s.preflight ? 'ready' : 'UNAVAILABLE') + ' · capture ' + (s.settings.capture || 'not started'),
    `Microphone blocks: ${s.blocks} · no-signal ${s.silentBlocks} · clipped ${s.clippedBlocks} · gaps ${s.pipeline?.gaps ?? 0}`,
    'Peak level: ' + (s.peak === null ? 'Unavailable' : s.peak.toFixed(1) + ' dBFS'),
    `Audio windows: ${s.windows.length} · skipped ${s.skipped || 0}`,
    `Valid face frames: ${s.frames.faceValid}/${s.frames.face} · body ${s.frames.poseValid}/${s.frames.pose}`,
    `Frames withheld (possible second person): ${s.guard.total}`,
    `Baseline metrics: ${c.ready} ready, ${c.unstable} unstable, ${c.insufficient} insufficient`,
    'Self-marked laughs: ' + s.marks.length, '',
    'Candidate laughter events (not confirmed): ' + e.length,
    ...e.slice(0, 20).map(x => `  ${x.start.toFixed(1)}–${x.end.toFixed(1)} s · peak ${x.peak.toFixed(2)} · ${x.evidence}${x.face === null ? ' (face not measured)' : ''}`), '',
    ...summarise(s.rows).map(m => m.median === null ? `${m.name}: Unavailable${top(m.missing) ? ' — ' + top(m.missing) : ''}`
      : `${m.name}: ${m.median.toFixed(2)} ${m.unit}${m.spread === null ? '' : ' ±' + m.spread.toFixed(2)} (${m.n} samples, ${pct(m.coverage)} coverage, conf ${m.confidence.toFixed(2)})`),
  ].join('\n');
}

function paint() {
  const W = plot.width, H = plot.height; g.clearRect(0, 0, W, H); g.strokeStyle = '#264439'; g.lineWidth = 1;
  for (let y = 0; y < H; y += 26) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
  const end = s.rows.length ? s.rows[s.rows.length - 1].t : 30, begin = Math.max(0, end - 30), x = t => (t - begin) / 30 * W;
  if (begin < CALIBRATION_SECONDS && s.rows.length) { g.fillStyle = '#78e2e214'; g.fillRect(x(begin), 0, x(CALIBRATION_SECONDS) - x(begin), H); }
  g.fillStyle = '#e8ce7138';
  for (const e of detectEvents(s.windows, limit().value)) if (e.end >= begin) g.fillRect(x(Math.max(begin, e.start)), 0, Math.max(1, x(e.end) - x(Math.max(begin, e.start))), H);
  let i = s.rows.length; while (i > 0 && s.rows[i - 1].t >= begin) i--;
  for (const [k, colour, fn] of [['db', '#8affad', n => -n / 100 * (H - 2)], ['mouthOpen', '#78e2e2', n => H - 2 - n * 400]]) {
    g.strokeStyle = colour; g.lineWidth = 2; g.beginPath(); let last = null;
    for (let j = i; j < s.rows.length; j++) {
      const r = s.rows[j]; if (!finite(r[k])) { if (r.why?.[k]) last = null; continue; } // a gap stays a gap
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
  s.calibrator.finish(); finished = s.startedAt > 0; // a scan that never began has nothing to report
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
    frames: s.frames, withheldFrames: s.guard.total, performance: s.scheduler.stats(), calibration: s.calibrator.result,
    summary: summarise(s.rows), events: events(), phaseComparison: s.mode === 30 ? compare(s.windows, th.value) : null, marks: s.marks, windows: s.windows, rows: s.rows, errors: s.errors,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, (k, v) => typeof v === 'number' ? n(v) : v)], { type: 'application/json' })), a = document.createElement('a');
  a.href = url; a.download = 'mixed-signals-v07.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$('start').onclick = start; $('stop').onclick = () => stop(); $('export').onclick = exportReport;
$('threshold').oninput = () => { render(); paint(); };
$('mark').onclick = () => { if (active) s.marks.push({ t: time(), label: 'Self-marked laugh' }); };
$('consent').onchange = () => { if (!$('consent').checked) stop('Consent withdrawn'); controls(); };
document.addEventListener('visibilitychange', () => { if (document.hidden) stop('Page hidden'); });
window.addEventListener('pagehide', () => { stop('Page closed'); closeModels(); });
controls(); paint();
