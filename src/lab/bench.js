// Scores labelled clips with the real YAMNet model. Clips are fetched by CI and never committed.
import { rng } from './synth.js';
import { denoise, noiseProfile } from '../engine/denoise.js';
import { readScores } from '../engine/audio.js';
const A = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@0.10.22-rc.20250304', out = [];
try {
  const m = await import(A + '/audio_bundle.mjs'), fs = await m.FilesetResolver.forAudioTasks(A + '/wasm');
  const clf = await m.AudioClassifier.createFromOptions(fs, { baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite' }, maxResults: 521, scoreThreshold: 0 });
  const score = x => { const r = readScores(clf.classify(x, 16000)); return [r.score, r.speech, r.rival].map(v => +v.toFixed(4)); }, rms = x => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
  for (const clip of await (await fetch('/bench/index.json')).json()) {
    const b = await (await fetch('/bench/' + clip.file)).arrayBuffer(), d = new Int16Array(b, 44, (b.byteLength - 44) >> 1), x = Float32Array.from(d, v => v / 32768);
    for (let a = 0, w = 0; a + 15600 <= x.length && w < 12; a += 7800, w++) {
      const s = x.slice(a, a + 15600), loud = rms(s); if (loud < 1e-4) continue;
      // The same sound further away, with steady room noise 10 dB below it. The profile comes from separate noise.
      const far = target => {
        const r = rng(w + 7), hiss = n => { let b = 0; return Float32Array.from({ length: n }, () => { b = 0.6 * b + (r() + r() + r() - 1.5) * 1.6 * target * 0.316; return b; }); };
        const noise = noiseProfile([hiss(48000)]), h = hiss(15600), y = s.map((v, k) => v * target / loud + h[k]); return [...score(y), ...score(denoise(y, noise))];
      };
      out.push([clip.label, clip.fold, clip.file, w, +loud.toFixed(5), ...score(s), ...far(0.005), ...far(0.0015)].join(','));
    }
  }
  document.getElementById('out').textContent = out.join('\n'); document.getElementById('state').textContent = 'Done';
} catch (e) { document.getElementById('state').textContent = 'ERROR ' + e.message; }
