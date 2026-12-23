// The page: camera, microphone, buttons and drawing. Everything that decides what a reading means is in ./engine and is
// tested without a browser. Dashboards should listen for the ms:* events on document rather than edit this file.
import { METRICS } from './engine/measurement.js';
import { CALIBRATION_SECONDS, Scan } from './engine/scan.js';
import { exportData, reportText } from './engine/report.js';
import { compare, DEFAULT_THRESHOLD, detectEvents, isHit, phaseAt } from './engine/laughter.js';
import { MAX_PEOPLE } from './engine/people.js';
import { CameraWatch, differs } from './engine/camera.js';
import { frameTime } from './engine/sync.js';
import { readScores } from './engine/audio.js';
import { LandmarkSmoother, finite } from './engine/math.js';
import { Vision, VISION_RUNTIME } from './vision.js';

const VERSION = '0.8.0-engine', AUDIO_RUNTIME = '0.10.22-rc.20250304';
const AUDIO_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@' + AUDIO_RUNTIME;
const YAMNET = 'https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite';
const MODEL_WAIT = 90000; // ms; after this the scan starts with whatever has loaded
const BODY_LINES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [27, 29], [29, 31], [28, 30], [30, 32]];
const COLOURS = ['#8affad', '#ffb86b', '#d7a0ff', '#78e2e2'];

const $ = id => document.getElementById(id);
const video = $('v'), overlay = $('overlay'), ctx = overlay.getContext('2d'), plot = $('plot'), g = plot.getContext('2d');
const emit = (name, detail) => document.dispatchEvent(new CustomEvent('ms:' + name, { detail }));
const wait = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (promise, ms, message) => { let id; return Promise.race([promise, new Promise((_, no) => { id = setTimeout(() => no(Error(message)), ms); })]).finally(() => clearTimeout(id)); };
const make = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props);

// ---- State -----------------------------------------------------------------------------------------------
// `token` invalidates every async continuation from an earlier start().
let mode = 30, count = 1, chosen = 0, token = 0, active = false, pending = false, finished = false, complete = false;
let scan, live, logs = [], errors = [], marks = [], settings = {};
// Models outlive a scan: reloading them on every start is slow and grows WebAssembly memory on phones.
const models = { audio: null, vision: new Vision(), mesh: [] };
let loadingAudio = null, loadingVision = Promise.resolve();
const states = { face: 'OFF', pose: 'OFF', audio: 'OFF' };
/** Browser resources and page-only bookkeeping of the current scan. */
const newLive = () => ({ stream: null, ac: null, nodes: [], startedAt: 0, frameReady: false, frameAt: 0, clock: null, sample: null, sampledAt: -1, changes: 0, silent: !video.requestVideoFrameCallback, lastUi: -1, raf: 0, vfc: 0, wake: null, loading: 'models', smoothers: [], hinted: null, muted: { audio: false, video: false }, watch: new CameraWatch() });
const newScan = extra => new Scan({ people: count, seconds: mode, emit, log, ...extra });

const threshold = () => Number($('threshold').value);
const time = () => Math.max(0, (performance.now() - live.startedAt) / 1000);
const clockText = t => String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(Math.floor(t % 60)).padStart(2, '0');
const status = text => { $('status').textContent = text; };
function log(text) { logs.push(text); if (logs.length > 400) logs.splice(0, 200); $('log').textContent = logs.slice(-20).join('\n'); }
function fail(where, e) { const m = where + ': ' + String(e?.message || e).slice(0, 250); if (errors.length < 100) errors.push(m); log(m); }
function setState(k, v) { states[k] = v; $(k + 'State').textContent = k.toUpperCase() + ': ' + v; if (scan && k !== 'audio') scan.available[k] = v === 'READY'; emit('state', { ...states }); }

// ---- Controls --------------------------------------------------------------------------------------------
// Group scans: every person ticks their own box. The first box is the page's original consent box.
const consentLabel = $('consent').closest('label'), soloText = consentLabel.querySelector('span').textContent;
const agreement = i => `Person ${i}: I am an adult, I chose to be in this scan, and I agree to my face, body and voice being measured on this device, and to model downloads from external hosts.`;
const countRow = make('div', '', { className: 'modes', id: 'peopleCount' }); countRow.style.gridTemplateColumns = 'repeat(4,minmax(0,1fr))'; countRow.setAttribute('role', 'group'); countRow.setAttribute('aria-label', 'Number of people');
const countButtons = Array.from({ length: MAX_PEOPLE }, (_, i) => make('button', i ? `${i + 1} people` : '1 person', { type: 'button', onclick: () => setCount(i + 1) })); countRow.append(...countButtons);
const extraConsent = Array.from({ length: MAX_PEOPLE - 1 }, (_, i) => { const l = make('label', ''), b = make('input', '', { type: 'checkbox', id: 'consent' + (i + 2) }); l.append(b, make('span', agreement(i + 2))); return l; });
const groupNote = make('small', 'Count everyone in view or earshot. Each person ticks their own box; if anyone unticks it, the scan stops. To keep people apart, the scan compares clothing colours while it runs. It does not recognise faces.');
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
  for (const b of countButtons) b.disabled = busy; for (const [k] of MODES) $(k).disabled = busy;
  $('mark').disabled = !active; $('export').disabled = !finished || busy; $('followed').disabled = !(complete && scan.seconds === 30);
}
for (const [k, n] of MODES) $(k).onclick = () => { mode = n; for (const [j, m] of MODES) $(j).setAttribute('aria-pressed', String(m === n)); };

const tiles = {};
for (const m of METRICS) {
  const tile = make('div', '', { className: 'metric' }), value = make('b', '—', { id: m.key }), note = make('small', m.unit);
  tile.dataset.metric = m.key; tile.append(make('small', m.name), value, note); $('metrics').append(tile); tiles[m.key] = { tile, value, note };
}
// Which participant the tiles and the mouth trace show.
const personRow = make('div', '', { className: 'modes', id: 'personTabs', hidden: true }); $('metrics').before(personRow);
function choosePerson(i) { chosen = i; [...personRow.children].forEach((b, k) => b.setAttribute('aria-pressed', String(k === i))); if (active) showMetrics(time()); paint(); }
function buildTabs() {
  const n = scan.people.length; chosen = 0; personRow.hidden = n === 1; personRow.style.display = n === 1 ? 'none' : ''; personRow.style.gridTemplateColumns = `repeat(${n},minmax(0,1fr))`; personRow.style.marginBottom = '8px';
  personRow.replaceChildren(...scan.people.map((_, i) => { const b = make('button', 'P' + (i + 1), { type: 'button', onclick: () => choosePerson(i) }); b.style.borderColor = COLOURS[i]; b.setAttribute('aria-pressed', String(i === 0)); return b; }));
}
const calChip = make('span', 'BASELINE: OFF', { id: 'calState' }); $('audioState').after(calChip);

function reset() {
  logs = []; errors = []; marks = []; settings = {}; finished = complete = false; live = newLive(); scan = newScan(); buildTabs();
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
  const c = await m.AudioClassifier.createFromOptions(files, { baseOptions: { modelAssetPath: YAMNET }, maxResults: 521, scoreThreshold: 0 });
  const check = readScores(c.classify(new Float32Array(15600), 16000));
  if (!check || check.score === null) { c.close(); throw Error(check ? 'Model reports no laughter categories' : 'No preflight categories'); }
  models.audio = c;
}
/** Loads are shared between scans, so stopping during a download does not waste it. */
async function loadModels(id) {
  for (const k of ['audio', 'face', 'pose']) setState(k, 'LOADING');
  live.loading = 'sound model';
  try {
    if (!models.audio) await (loadingAudio ||= createAudio().finally(() => { loadingAudio = null; }));
    if (id !== token) return;
    scan.classify = x => models.audio.classify(x, 16000); setState('audio', 'READY'); log('Audio model ready · ' + AUDIO_RUNTIME);
  } catch (e) { if (id !== token) return; setState('audio', 'FAILED'); fail('Audio initialization', e); }
  // One load at a time: a second scan started during a download waits for it instead of racing it.
  let r; const n = scan.people.length;
  try { r = await (loadingVision = loadingVision.catch(() => {}).then(() => models.vision.init(n, stage => { if (id === token) live.loading = stage; }))); } catch (e) { r = { errors: { face: e, pose: e } }; }
  if (id !== token) return;
  for (const k of ['face', 'pose']) if (r[k]) setState(k, 'READY'); else { setState(k, 'FAILED'); fail(k + ' initialization', r.errors[k] || 'unavailable'); }
  if (r.mesh?.length) models.mesh = r.mesh;
  const v = models.vision; settings.vision = v.where; scan.setBackground(v.where === 'worker');
  log('Vision runs ' + (v.where === 'worker' ? 'in the background' : 'on the main thread' + (v.reason ? ' (' + v.reason + ')' : '')));
}
function closeModels() { try { models.audio?.close(); } catch { /* already closed */ } models.audio = null; models.vision.close(); }

// ---- Capture ---------------------------------------------------------------------------------------------
async function start() {
  if (active || pending || !allAgreed()) return;
  reset(); pending = true; const id = ++token, me = live; controls(); status('Requesting devices…');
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
      t.onmute = () => { if (id === token) { me.muted[t.kind] = true; log(t.kind + ' interrupted by the system'); } };
      t.onunmute = () => { if (id === token) { me.muted[t.kind] = false; log(t.kind + ' resumed'); if (t.kind === 'video') video.play().catch(() => {}); } };
    }
    const as = stream.getAudioTracks()[0]?.getSettings?.() || {}, vs = stream.getVideoTracks()[0]?.getSettings?.() || {};
    settings = { echoCancellation: as.echoCancellation ?? null, noiseSuppression: as.noiseSuppression ?? null, autoGainControl: as.autoGainControl ?? null, sampleRate: me.ac.sampleRate, frameRate: vs.frameRate ?? null };
    await preview(stream); if (id !== token) return;
    if (me.ac.state !== 'running') await withTimeout(me.ac.resume(), 5000, 'Audio did not start; tap Start again').catch(e => fail('Audio', e));
    if (id !== token) return;
    me.ac.onstatechange = () => {
      if (id !== token) return;
      log('Audio context ' + me.ac.state); if (me.ac.state !== 'running') me.ac.resume().catch(() => {});
    };
    await connectAudio(me, id); if (id !== token) return;
    log(`Camera ${video.videoWidth} × ${video.videoHeight} · mic ${me.ac.sampleRate} Hz`);
    if (settings.autoGainControl || settings.noiseSuppression) log('Browser kept voice processing on: loudness is not comparable between sessions.');
    // The baseline is measured in the first seconds, so the clock must not start before the models can see.
    const began = performance.now(), told = () => { if (id === token) status(`Loading ${me.loading}… ${Math.round((performance.now() - began) / 1000)} s`); }, ticker = setInterval(told, 1000);
    let timer; told();
    try { await Promise.race([loadModels(id), new Promise(r => { timer = setTimeout(r, MODEL_WAIT); })]); } finally { clearTimeout(timer); clearInterval(ticker); }
    if (id !== token) return;
    settings.loadSeconds = Math.round((performance.now() - began) / 100) / 10;
    await steady(me, id); if (id !== token) return;
    for (const k of ['audio', 'face', 'pose']) if (states[k] === 'LOADING') log(k + ' model is still loading; it will join the scan when ready');
    pending = false; active = true; me.startedAt = performance.now(); $('hud').textContent = 'LIVE / LOCAL'; status('Scan active.');
    controls(); watchFrames(id); keepAwake(id); me.raf = requestAnimationFrame(tick);
  } catch (e) { if (id === token) { fail('Startup', e); stop('Unable to start'); } }
}
/** Shows the camera. Safari may refuse play() yet start by itself, so what counts is whether pictures arrive. */
async function preview(stream) {
  video.muted = video.playsInline = video.autoplay = true; connect(stream); video.hidden = overlay.hidden = false; $('placeholder').hidden = true;
  let refused = null; const showing = () => video.readyState >= 2 && video.videoWidth > 0 && !video.paused;
  for (const until = performance.now() + 8000; performance.now() < until;) {
    await video.play().catch(e => { refused = e; });
    for (let i = 0; i < 10 && !showing(); i++) await wait(50);
    if (showing()) return;
  }
  throw Error('Camera preview did not start' + (refused ? ': ' + refused.message : ''));
}
/** Makes sure pictures keep coming before the clock starts: a camera that froze after its first one would spoil the baseline. */
async function steady(me, id) {
  for (let i = 0; i < 4 && id === token; i++) {
    if (i) { log('The camera froze before the scan; reconnecting'); video.srcObject = null; connect(me.stream); await video.play().catch(() => {}); }
    if (await flowing(me, id)) return;
  }
}
async function flowing(me, id) {
  let seen = 0, changes = 0, request = 0; const next = () => { seen++; request = video.requestVideoFrameCallback(next); };
  if (video.requestVideoFrameCallback) request = video.requestVideoFrameCallback(next);
  for (const until = performance.now() + 2500; performance.now() < until && id === token && seen < 3 && changes < 8;) { await wait(100); if (id === token && newPixels(me)) changes++; }
  if (request) video.cancelVideoFrameCallback(request);
  if (seen >= 3) return true; me.silent = seen === 0 && changes > 2; return me.silent;
}
const peek = make('canvas', '', { width: 64, height: 36 }).getContext('2d', { willReadFrequently: true }); peek.imageSmoothingEnabled = false; // raw pixels, not averages
/** Compares a grid of raw pixels with the previous call. */
function newPixels(me) {
  if (video.readyState < 2 || !video.videoWidth) return false;
  peek.drawImage(video, 0, 0, 64, 36); const now = peek.getImageData(0, 0, 64, 36).data, old = me.sample; me.sample = now; return !!old && differs(old, now);
}
/** Pictures only: a microphone track on the video element can stall the picture or change the phone's audio route. */
function connect(stream) { video.srcObject = new MediaStream(stream.getVideoTracks()); }
async function connectAudio(me, id) {
  const ac = me.ac, src = ac.createMediaStreamSource(me.stream), mute = ac.createGain();
  mute.gain.value = 0; mute.connect(ac.destination); me.nodes.push(src, mute);
  const receive = (samples, frame) => { if (active && id === token && !scan.hear(samples, frame, ac.sampleRate, time())) { scan.classify = null; setState('audio', 'FAILED'); } };
  try {
    if (!ac.audioWorklet) throw Error('not supported');
    await withTimeout(ac.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url)), 5000, 'timed out');
    if (id !== token) return;
    const node = new AudioWorkletNode(ac, 'ms-capture', { numberOfOutputs: 1 });
    node.port.onmessage = e => receive(e.data.samples, e.data.frame);
    src.connect(node); node.connect(mute); me.nodes.push(node); settings.capture = 'AudioWorklet';
  } catch (e) {
    if (id !== token) return;
    // This old interface runs on the page itself, so a large block is needed to survive slow vision frames.
    const size = 8192, node = ac.createScriptProcessor(size, 1, 1); let expected = 0;
    node.onaudioprocess = ev => {
      // playbackTime jitters, and some WebKit versions omit it: trust it only for jumps of half a block or more.
      const at = Math.round(ev.playbackTime * ac.sampleRate); if (Math.abs(at - expected) > size / 2) expected = at;
      receive(new Float32Array(ev.inputBuffer.getChannelData(0)), expected); expected += size;
    };
    src.connect(node); node.connect(mute); me.nodes.push(node); settings.capture = 'ScriptProcessor';
    log('AudioWorklet unavailable (' + e.message + '); using fallback capture.');
  }
}

/** Notes when each real camera frame was taken. */
function watchFrames(id) {
  if (!video.requestVideoFrameCallback) return;
  if (live.vfc) video.cancelVideoFrameCallback(live.vfc);
  const next = (now, meta) => { if (id !== token) return; const f = frameTime(meta, performance.now()); arrived(f.at, f.source); live.vfc = video.requestVideoFrameCallback(next); };
  live.vfc = video.requestVideoFrameCallback(next);
}
function arrived(at, clock) { live.frameAt = at; live.clock = clock; scan.frames.camera++; live.frameReady = live.watch.frame(time()); }
/** The picture froze: play the video again if it was paused, otherwise connect it afresh. */
function revive(attempt) {
  const paused = video.paused; log(`No new camera picture for ${(time() - live.watch.last).toFixed(1)} s (${paused ? 'paused' : 'playing'}, state ${video.readyState}); ${paused && attempt === 1 ? 'resuming' : 'reconnecting'}`);
  if (!paused || attempt > 1) { video.srcObject = null; connect(live.stream); }
  video.play().catch(() => {}); watchFrames(token);
}
/** Whether there is a picture that has not been looked at. */
function newFrame(t) {
  if (live.silent) { if (!live.frameReady && newPixels(live)) arrived(0, 'callback'); live.frameAt = performance.now(); } // the picture read now is at least this new
  // No announcement for a while: is the picture frozen, or did only the announcements stop? If the pixels keep changing,
  // compare pixels from now on. This is known before the camera counts as frozen, so nothing is reconnected in vain.
  else if (t - live.watch.last > 0.5 && t - live.sampledAt > 0.2) {
    if (live.sampledAt <= live.watch.last) { live.sample = null; live.changes = 0; } live.sampledAt = t; if (newPixels(live)) live.changes++;
    if (live.changes >= 3) { live.silent = true; log('The browser stopped announcing camera frames; comparing pictures instead'); }
  }
  return live.frameReady && !scan.interrupted.video;
}
async function keepAwake(id) {
  try { const w = await navigator.wakeLock?.request('screen'); if (id !== token) w?.release(); else live.wake = w; } catch { /* optional */ }
}

// ---- Scan loop -------------------------------------------------------------------------------------------
const CUES = { quiet: 'Face the camera, relax, stay quiet', speech: 'Speak normally', laughter: 'Laugh or giggle naturally', quiet_end: 'Stay quiet again' };
function tick() {
  if (!active) return;
  const t = time();
  if (t >= scan.seconds) { complete = true; stop('Scan complete'); return; }
  $('timer').textContent = clockText(t);
  $('cue').textContent = scan.seconds === 30 ? CUES[phaseAt(t)] : t < CALIBRATION_SECONDS ? CUES.quiet : 'Self-scan active';
  if (live.muted.video) live.watch.hold(t); const remedy = live.watch.check(t); if (remedy) revive(remedy);
  scan.interrupted.video = live.muted.video ? 'camera interrupted' : live.watch.frozen ? 'camera frozen' : null; scan.interrupted.audio = live.muted.audio || live.ac?.state !== 'running';
  if (!models.vision.busy && newFrame(t)) look(token).catch(e => { if (active) fail('Vision', e); });
  scan.tick(t);
  if (t - live.lastUi >= 0.5) { live.lastUi = t; showMetrics(t); render(); paint(); }
  live.raf = requestAnimationFrame(tick);
}
/** One vision step: ask the scan what to look at, wait without blocking the page, hand the result back. */
async function look(id) {
  const now = performance.now(), job = scan.next(now, Math.max(0, (live.frameAt - live.startedAt) / 1000), time(), video.videoWidth, video.videoHeight); if (!job) return;
  live.frameReady = false; let r;
  try { r = await models.vision.run(job.kind, video, job.views, now, !!job.sweep); }
  catch (e) { if (id === token) { fail(job.kind + ' inference', e); if (scan.pictureFailed(job)) setState(job.kind, 'FAILED'); } return; }
  if (id !== token || !active) return;
  if (overlay.width !== job.width || overlay.height !== job.height) { overlay.width = job.width; overlay.height = job.height; }
  scan.picture(job, r, time()); drawOverlay(time()); if (scan.ended) stop(scan.ended);
}

// ---- Display ---------------------------------------------------------------------------------------------
const fixed = (x, d) => { const v = x.toFixed(d); return Number(v) === 0 ? v.replace('-', '') : v; }; // no "-0.00"
const signed = (x, d) => { const v = fixed(x, d); return Number(v) > 0 ? '+' + v : v; };
function showMetric(m, text, note) { const el = tiles[m.key]; el.value.textContent = text ?? '—'; el.note.textContent = note; }
function showMetrics(t) {
  const who = scan.people[chosen], first = scan.people[0], keep = Math.min(2.5, Math.max(0.8, 2.5 * who.pace)); // slower devices update less often
  for (const m of METRICS) {
    const src = m.source === 'audio' ? first : who, v = src.seen[m.key]; // one microphone for everyone
    if (!v || t - v.t > keep) { showMetric(m, null, src.rows.slice(-8).map(r => r.why?.[m.key]).filter(Boolean).pop() || m.unit); continue; }
    const d = m.source === 'audio' || who.unsure ? null : who.calibrator.delta(m.key, v.value);
    showMetric(m, fixed(src.display[m.key], m.digits), `${m.unit} · conf ${v.q.toFixed(2)}${d === null ? '' : ' · Δ ' + signed(d, m.digits)}`);
    tiles[m.key].tile.style.opacity = String(0.55 + 0.45 * v.q);
  }
  const p = scan.scheduler.stats(), per = n => (n / Math.max(t, 1)).toFixed(0), set = scan.people.filter(q => q.calibrator.counts().ready > 0).length;
  $('hud').textContent = `LIVE / LOCAL · F ${per(scan.frames.face)}/s ${p.face.costMs}ms · P ${per(scan.frames.pose)}/s ${p.pose.costMs}ms`;
  $('count').textContent = `${scan.rows.length} samples · ${scan.windows.length} audio windows${scan.sound?.pipeline.gaps ? ` · ${scan.sound.pipeline.gaps} audio gaps` : ''}`;
  calChip.textContent = 'BASELINE: ' + (scan.solo ? first.calibrator.result ? first.calibrator.counts().ready + ' READY' : 'MEASURING' : `${set}/${scan.people.length} PEOPLE`);
  const w = scan.windows[scan.windows.length - 1]; if (w) { $('score').textContent = w.score === null ? '—' : w.score.toFixed(3); $('top').textContent = w.top; }
  const hint = live.watch.lostForGood ? 'The camera stopped sending pictures. Sound is still measured. To get the picture back, tap Stop, then Start.' : scan.hint(t); if (hint !== live.hinted) { live.hinted = hint; status(hint || 'Scan active.'); }
}

const point = p => [(1 - p.x) * overlay.width, p.y * overlay.height]; // the preview is mirrored
function drawPoints(p, links, colour) {
  const ok = i => p[i] && (p[i].visibility ?? 1) >= 0.65;
  ctx.strokeStyle = ctx.fillStyle = colour; ctx.lineWidth = 0.6; ctx.globalAlpha = 0.6; ctx.beginPath();
  for (const [a, b] of links) if (ok(a) && ok(b)) { ctx.moveTo(...point(p[a])); ctx.lineTo(...point(p[b])); }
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
  scan.people.forEach((p, i) => {
    const f = p.face, b = p.pose, bodyColour = scan.solo ? '#78e2e2' : COLOURS[i], smooth = live.smoothers[i] ||= new LandmarkSmoother();
    if (f?.points && t - f.t < Math.max(0.4, 1.5 * p.pace)) {
      drawPoints(smooth.next(f.points, f.t), models.mesh, COLOURS[i]);
      if (scan.solo) annotate(f.points, 33, 263, p.seen.headTilt, t, 'HEAD', COLOURS[i]); else tag(f.points[10], `P${i + 1}${p.unclear || p.unsure ? ' ?' : ''}`, COLOURS[i]);
    } else smooth.reset();
    if (b?.points && t - b.t < 0.6) { drawPoints(b.points, BODY_LINES, bodyColour); if (scan.solo) annotate(b.points, 11, 12, p.seen.shoulderTilt, t, 'SHOULDER', bodyColour); }
  });
}
function tag(at, text, colour) {
  const [x, y] = point(at), size = Math.round(overlay.width / 36), top = Math.max(size * 1.4, y - size * 0.4);
  ctx.font = `bold ${size}px monospace`; const wide = ctx.measureText(text).width + size * 0.6;
  ctx.fillStyle = '#071710e8'; ctx.fillRect(x - wide / 2, top - size * 1.1, wide, size * 1.4); ctx.fillStyle = colour; ctx.fillText(text, x - wide / 2 + size * 0.3, top);
}

function render() {
  const th = scan.threshold(threshold()), scored = scan.windows.filter(w => finite(w.score));
  $('thresholdText').textContent = threshold().toFixed(2) + (th.raised ? ` (raised to ${th.value.toFixed(2)} for room noise)` : '');
  $('hits').textContent = scored.length ? scored.filter(w => isHit(w, th.value)).length : '—';
  $('groups').textContent = scored.length ? detectEvents(scored, th.value).length : '—';
  $('comparison').textContent = scan.seconds === 30 && scored.length
    ? [...new Set([0.2, 0.05, 0.02, 0.01, th.value])].map(x => x.toFixed(2) + ' threshold: ' + compare(scored, x).map(p => `${p.phase} ${p.hits}/${p.n}`).join(' · ')).join('\n') + '\nWindows overlap by half, so these are not independent counts.'
    : 'Run a guided test for phase comparison.';
  if (finished) $('summary').textContent = reportText(scan, { chosen: threshold(), settings, marks, soundReady: states.audio === 'READY' });
}
function paint() {
  const W = plot.width, H = plot.height; g.clearRect(0, 0, W, H); g.strokeStyle = '#264439'; g.lineWidth = 1;
  for (let y = 0; y < H; y += 26) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
  const all = scan.rows, end = all.length ? all[all.length - 1].t : 30, begin = Math.max(0, end - 30), x = t => (t - begin) / 30 * W;
  if (begin < CALIBRATION_SECONDS && all.length) { g.fillStyle = '#78e2e214'; g.fillRect(x(begin), 0, x(CALIBRATION_SECONDS) - x(begin), H); }
  g.fillStyle = '#e8ce7138';
  for (const e of detectEvents(scan.windows, scan.threshold(threshold()).value)) if (e.end >= begin) g.fillRect(x(Math.max(begin, e.start)), 0, Math.max(1, x(e.end) - x(Math.max(begin, e.start))), H);
  for (const [k, colour, fn, rows] of [['db', '#8affad', n => -n / 100 * (H - 2), all], ['mouthOpen', '#78e2e2', n => H - 2 - n * 400, scan.people[chosen].rows]]) {
    let i = rows.length; while (i > 0 && rows[i - 1].t >= begin) i--;
    g.strokeStyle = colour; g.lineWidth = 2; g.beginPath(); let last = null;
    for (let j = i; j < rows.length; j++) {
      const r = rows[j]; if (!finite(r[k]) || r.unsure) { if (r.unsure || r.why?.[k]) last = null; continue; } // a gap stays a gap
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
  ++token; active = pending = false; cancelAnimationFrame(live.raf); if (live.vfc) video.cancelVideoFrameCallback?.(live.vfc);
  for (const n of live.nodes) { if (n.port) n.port.onmessage = null; if ('onaudioprocess' in n) n.onaudioprocess = null; try { n.disconnect(); } catch { /* not connected */ } }
  live.stream?.getTracks().forEach(t => { t.onended = t.onmute = t.onunmute = null; t.stop(); });
  if (live.ac) { live.ac.onstatechange = null; live.ac.close().catch(() => {}); }
  live.wake?.release?.().catch?.(() => {}); live.nodes = []; live.stream = live.ac = live.wake = null;
  video.pause(); video.srcObject = null; video.hidden = overlay.hidden = true; $('placeholder').hidden = false; ctx.clearRect(0, 0, overlay.width, overlay.height);
  finished = live.startedAt > 0; if (finished) { scan.finish(time()); settings.cameraFreezes = live.watch.freezes; settings.cameraFrozenSeconds = Math.round(10 * live.watch.total(time())) / 10; } // a scan that never began has nothing to report
  if (!scan.solo) clearConsent(); // the next group may be different people
  $('hud').textContent = 'OFFLINE'; $('cue').textContent = reason; status(reason + '. Camera and microphone off.');
  render(); paint(); controls(); emit('state', { ...states, stopped: reason });
}
function exportReport() {
  if (!finished) return;
  const text = exportData(scan, { version: VERSION, runtime: { audio: AUDIO_RUNTIME, vision: VISION_RUNTIME }, complete, promptsFollowed: scan.seconds === 30 ? $('followed').checked : null, chosen: threshold(), states, settings, marks, errors, clock: live.clock });
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' })), a = make('a', '', { href: url, download: 'mixed-signals-v08.json' });
  a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
}

$('start').onclick = start; $('stop').onclick = () => stop(); $('export').onclick = exportReport;
$('threshold').oninput = () => { render(); paint(); };
$('mark').onclick = () => { if (active) marks.push({ t: time(), label: 'Self-marked laugh' }); };
for (const b of boxes) b.onchange = () => { if (!b.checked && boxes.indexOf(b) < scan.people.length) stop('Consent withdrawn'); controls(); };
document.addEventListener('visibilitychange', () => { if (document.hidden) stop('Page hidden'); });
window.addEventListener('pagehide', () => { stop('Page closed'); closeModels(); });
// Lets the dashboard offer a "set neutral now" button.
document.addEventListener('ms:recalibrate', () => { if (active) scan.people.forEach((_, i) => scan.restart(i, time(), 'new neutral requested')); });
$('threshold').value = DEFAULT_THRESHOLD; reset(); setCount(1);
