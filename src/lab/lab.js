import { babble, drawFace, drawPerson, giggle, rng, scene } from './synth.js';
import { measureFace } from '../engine/face.js';
import { cropFor, fromCrop } from '../engine/roi.js';
import { light } from '../vision-core.js';
const A = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@0.10.22-rc.20250304', V = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21', M = 'https://storage.googleapis.com/mediapipe-models/';
const $ = id => document.getElementById(id), say = s => { $('out').textContent += s + '\n'; }, pause = () => new Promise(r => setTimeout(r, 10));
const f = (x, d = 2) => Number.isFinite(x) ? x.toFixed(d) : '-', med = a => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
const canvas = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });
const angles = m => { if (!m) return null; const d = m.data, n = c => { const v = [d[c * 4], d[c * 4 + 1], d[c * 4 + 2]], l = Math.hypot(...v); return v.map(x => x / l); }, X = n(0), Y = n(1), Z = n(2), D = 180 / Math.PI; return [Math.atan2(Z[0], Z[2]) * D, Math.asin(Z[1]) * D, -Math.atan2(X[1], Y[1]) * D]; };
const sect = async (name, fn) => { $('state').textContent = 'Running: ' + name; say('\n## ' + name); await pause(); try { await fn(); } catch (e) { say('ERROR ' + (e?.message || e)); } await pause(); };
$('run').onclick = async () => {
  $('run').disabled = true; $('out').textContent = ''; say(navigator.userAgent); let clf, vis, files, face1, img;
  const faceOpts = o => ({ baseOptions: { modelAssetPath: M + 'face_landmarker/face_landmarker/float16/1/face_landmarker.task' }, outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true, ...o });
  await sect('A1 audio segments', async () => {
    const m = await import(A + '/audio_bundle.mjs'), fs = await m.FilesetResolver.forAudioTasks(A + '/wasm');
    clf = await m.AudioClassifier.createFromOptions(fs, { baseOptions: { modelAssetPath: M + 'audio_classifier/yamnet/float32/1/yamnet.tflite' }, maxResults: 521, scoreThreshold: 0 });
    for (const n of [15600, 16000]) { const x = babble(1).slice(0, n); const y = new Float32Array(n); y.set(x); const t = performance.now(), r = clf.classify(y, 16000); say(`${n} samples -> ${r.length} result(s), timestamps ${r.map(q => q.timestampMs)}, categories ${r[0].classifications[0].categories.length}, ${f(performance.now() - t, 1)} ms`); if (r.length > 1) say('  tops: ' + r.map(q => q.classifications[0].categories.reduce((a, b) => a.score > b.score ? a : b).categoryName)); }
  });
  await sect('A2 YAMNet on generated sound, raw vs level-normalised', async () => {
    const L = /^(Laughter|Giggle|Snicker|Belly laugh|Chuckle, chortle)$/, look = x => { const c = clf.classify(x, 16000)[0].classifications[0].categories, top = c.reduce((a, b) => a.score > b.score ? a : b); return { l: Math.max(...c.filter(q => L.test(q.categoryName)).map(q => q.score)), s: c.find(q => q.categoryName === 'Speech').score, top: top.categoryName }; };
    for (const [name, make] of [['giggle', giggle], ['babble', babble]]) for (const gain of [1, 0.1, 0.03, 0.01]) { const raw = [], nor = []; for (let seed = 1; seed <= 8; seed++) { const x = make(0.975, { seed, f0: name === 'giggle' ? 260 + seed * 25 : 100 + seed * 15 }); raw.push(look(x.map(v => v * gain))); nor.push(look(x)); } say(`${name} gain ${gain}: raw laugh med ${f(med(raw.map(q => q.l)), 3)} speech ${f(med(raw.map(q => q.s)), 3)} top ${raw.map(q => q.top).slice(0, 4)} | normalised laugh ${f(med(nor.map(q => q.l)), 3)} speech ${f(med(nor.map(q => q.s)), 3)}`); }
  });
  await sect('V0 load vision', async () => { const t = performance.now(); vis = await import(V + '/+esm'); files = await vis.FilesetResolver.forVisionTasks(V + '/wasm'); img = await vis.FaceLandmarker.createFromOptions(files, faceOpts({ runningMode: 'IMAGE', numFaces: 2 })); say(`loaded in ${f(performance.now() - t, 0)} ms`); });
  const full = canvas(1280, 720), c = full.getContext('2d', { willReadFrequently: true }), crop = canvas(256, 256), k = crop.getContext('2d'), k2 = k;
  const cut = (x, y, side) => { k.fillStyle = '#888'; k.fillRect(0, 0, 256, 256); k.drawImage(full, x - side / 2, y - side / 2, side, side, 0, 0, 256, 256); };
  await sect('V1 smallest drawn face found: full 1280x720 frame vs 256 px crop', async () => {
    for (const size of [320, 200, 140, 100, 70, 50, 36, 26, 18]) { scene(c, 1280, 720); drawFace(c, { x: 640, y: 330, size }); const a = img.detect(full).faceLandmarks.length; cut(640, 330, size * 2.2); const b = img.detect(crop).faceLandmarks.length; say(`${size}px: full ${a ? 'yes' : 'NO'}  crop ${b ? 'yes' : 'NO'}`); }
    scene(c, 1280, 720); drawFace(c, { x: 640, y: 330, size: 320 }); $('view').getContext('2d').drawImage(full, 0, 0, 640, 360);
  });
  await sect('V2 orientation of one unchanged frontal face: crop tightness and place in frame', async () => {
    const read = (el, tag) => { const r = img.detect(el), a = angles(r.facialTransformationMatrixes?.[0]), p = r.faceLandmarks[0]; if (!p) return say(tag + ': no face'); const W = el.width, H = el.height, P = i => [p[i].x * W, -p[i].y * H, -p[i].z * W], X = P(263).map((v, i) => v - P(33)[i]), Y0 = P(10).map((v, i) => v - P(152)[i]), cr = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], n = v => { const l = Math.hypot(...v); return v.map(x => x / l); }, x = n(X), z = n(cr(x, Y0)), y = cr(z, x), D = 180 / Math.PI; say(`${tag}: matrix yaw/pitch/roll ${a.map(v => f(v, 1))} | landmarks ${[Math.atan2(z[0], z[2]) * D, Math.asin(z[1]) * D, -Math.atan2(x[1], y[1]) * D].map(v => f(v, 1))}`); };
    for (const x of [200, 640, 1080]) { scene(c, 1280, 720); drawFace(c, { x, y: 340, size: 200 }); read(full, 'frame x=' + x); cut(x, 340, 440); read(crop, '  crop'); }
    for (const m of [1.6, 2.2, 3, 4]) { cut(1080, 340, 200 * m); read(crop, 'crop margin ' + m); }
    for (const roll of [-30, -15, 15, 30]) { scene(c, 1280, 720); drawFace(c, { x: 640, y: 340, size: 200, roll }); read(full, 'drawn roll ' + roll); }
  });
  await sect('V3 drawn iris movement recovered, by face size (crop)', async () => {
    for (const size of [300, 120, 60, 40]) { const row = []; for (const g of [-0.8, -0.4, 0, 0.4, 0.8]) { scene(c, 1280, 720); drawFace(c, { x: 640, y: 340, size, gazeX: g }); cut(640, 340, size * 2.2); const p = img.detect(crop).faceLandmarks[0]; row.push(p ? f([[33, 133, 468], [362, 263, 473]].reduce((s, [a, b, i]) => s + (p[i].x - p[a].x) / (p[b].x - p[a].x) - 0.5, 0) / 2, 3) : '-'); } say(`${size}px: ${row.join('  ')}`); }
  });
  await sect('V4 video mode cost: asking for 1, 2 or 5 faces when 1 is present', async () => {
    for (const numFaces of [1, 2, 5]) { face1 = await vis.FaceLandmarker.createFromOptions(files, faceOpts({ runningMode: 'VIDEO', numFaces })); const ms = []; for (let i = 0; i < 40; i++) { scene(c, 1280, 720); drawFace(c, { x: 600 + i * 2, y: 340, size: 200 }); const t = performance.now(); face1.detectForVideo(full, 1e6 + i * 66); if (i > 5) ms.push(performance.now() - t); } say(`numFaces ${numFaces}: median ${f(med(ms), 1)} ms`); face1.close(); }
    const ms = []; for (let i = 0; i < 25; i++) { cut(640, 340, 440); const t = performance.now(); img.detect(crop); if (i > 3) ms.push(performance.now() - t); } say(`image mode on 256 px crop: median ${f(med(ms), 1)} ms`);
  });
  await sect('V5 pose on drawn people: size, and head point for cropping', async () => {
    const pose = await vis.PoseLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: M + 'pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task' }, runningMode: 'IMAGE', numPoses: 5 });
    for (const h of [640, 480, 340, 240, 160]) { scene(c, 1280, 720); const y = 360 - h * 0.4; drawPerson(c, { x: 640, y, h }); const t = performance.now(), r = pose.detect(full).landmarks, ms = performance.now() - t; const p = r[0], fc = img.detect(full).faceLandmarks.length; let cr = '-'; if (p) { cut(p[0].x * 1280, p[0].y * 720, h * 0.23); cr = img.detect(crop).faceLandmarks.length ? 'yes' : 'NO'; } say(`body ${h}px (face ${Math.round(h / 7.5 * 0.78)}px): poses ${r.length}, nose error ${p ? f(Math.hypot(p[0].x * 1280 - 640, p[0].y * 720 - y), 0) + 'px' : '-'}, face in full frame ${fc ? 'yes' : 'NO'}, face via pose crop ${cr}, ${f(ms, 0)} ms`); }
    scene(c, 1280, 720); [180, 480, 790, 1100].forEach((x, i) => drawPerson(c, { x, y: 130, h: 460, shirt: ['#3f6d9c', '#9c4a3f', '#4c8a55', '#8a7a3a'][i] })); const t = performance.now(), r = pose.detect(full).landmarks; say(`4 people: poses ${r.length} at x ${r.map(p => Math.round(p[0].x * 1280))}, faces full frame ${img.detect(full).faceLandmarks.length}, ${f(performance.now() - t, 0)} ms`); pose.close();
    $('view').getContext('2d').drawImage(full, 0, 0, 640, 360);
  });
  await sect('V6 engine readings from poor pictures: drawn tilt 12, iris 0.10, mouth fixed; mean and spread over 10 pictures', async () => {
    const r = rng(5), soft = canvas(400, 400), sc = soft.getContext('2d'), G = 0.4, clean = {};
    const spoil = (x, y, side, kind) => { // changes the picture around the face the way a weak camera does
      const a = Math.round(x - side / 2), b = Math.round(y - side / 2), n = Math.round(side); if (kind === 'clean') return;
      if (kind === 'soft') { const m = Math.max(8, Math.round(n * 0.55)); if (soft.width < m) soft.width = soft.height = m; sc.drawImage(full, a, b, n, n, 0, 0, m, m); c.drawImage(soft, 0, 0, m, m, a, b, n, n); }
      const d = c.getImageData(a, b, n, n), dark = kind === 'dark' ? 0.3 : 1, amp = kind === 'soft' ? 6 : 14; for (let i = 0; i < d.data.length; i += 4) for (let k = 0; k < 3; k++) d.data[i + k] = d.data[i + k] * dark + (r() + r() + r() - 1.5) * 2 * amp; c.putImageData(d, a, b);
    };
    say('face  picture  found  eye px | tilt mean/spread  turn  nod | iris mean/spread (conf) | mouth mean/spread');
    for (const size of [200, 120, 90, 67, 50, 40, 30, 22]) for (const kind of ['clean', 'noisy', 'soft', 'dark']) {
      const got = [], lights = []; for (let k = 0; k < (kind === 'clean' ? 3 : 10); k++) { const x = 640 + 3 * r(), y = 330 + 3 * r(); scene(c, 1280, 720); drawFace(c, { x, y, size, roll: 12, gazeX: G, mouth: 0.3 }); const box = cropFor({ x, y, size: size * 1.28 }); spoil(x, y, box.side + 8, kind); k2.fillRect(0, 0, 256, 256); k2.drawImage(full, box.x, box.y, box.side, box.side, 0, 0, 256, 256); const q = img.detect(crop), lit = light(crop, 256 / box.side); lights.push(lit); if (q.faceLandmarks[0]) got.push(measureFace(fromCrop(q.faceLandmarks[0], box, 1280, 720), 1280, 720, q.faceBlendshapes[0].categories, q.facialTransformationMatrixes[0], true)); }
      const stat = key => { const v = got.map(m => m.raw?.[key] ?? m.values[key]).filter(Number.isFinite); if (!v.length) return ['-', '-']; const m = v.reduce((a, b) => a + b, 0) / v.length; return [m, Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length)]; }, [t, y, p, i, o] = ['headTilt', 'headYaw', 'headPitch', 'irisOffset', 'mouthOpen'].map(stat), conf = med(got.map(m => m.q.irisOffset ?? 0).concat(0)), n = (v, d) => typeof v === 'number' ? v.toFixed(d) : v;
      const bright = med(lights.map(l => l.mean)), clarity = med(lights.map(l => l.clarity));
      say(`${size}px ${kind.padEnd(5)} ${got.length}/${kind === 'clean' ? 3 : 10}  ${n(size * 0.22, 0)} | ${n(t[0], 1)}/${n(t[1], 1)}  ${n(y[0], 1)}/${n(y[1], 1)}  ${n(p[0], 1)}/${n(p[1], 1)} | ${n(i[0], 3)}/${n(i[1], 3)} (${n(conf, 2)}) | ${n(o[0], 3)}/${n(o[1], 3)} | light ${n(bright, 0)} clarity ${n(clarity, 1)}`);
    }
  });
  $('state').textContent = 'Done';
};
