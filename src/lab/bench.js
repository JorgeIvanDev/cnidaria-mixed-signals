// Scores labelled clips with the real YAMNet model. Clips are fetched by CI and never committed.
import { rng } from './synth.js';
import { describe, normalise } from '../engine/giggle.js';
const A = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@0.10.22-rc.20250304', out = [];
try {
  const m = await import(A + '/audio_bundle.mjs'), fs = await m.FilesetResolver.forAudioTasks(A + '/wasm');
  const clf = await m.AudioClassifier.createFromOptions(fs, { baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/audio_classifier/yamnet/float32/1/yamnet.tflite' }, maxResults: 521, scoreThreshold: 0 });
  const L = /^(Laughter|Giggle|Snicker|Belly laugh|Chuckle, chortle)$/, score = x => { const c = clf.classify(x, 16000)[0].classifications[0].categories, g = n => c.find(q => q.categoryName === n)?.score ?? 0; return [Math.max(...c.filter(q => L.test(q.categoryName)).map(q => q.score)), g('Speech'), g('Silence')].map(v => +v.toFixed(4)); };
  for (const clip of await (await fetch('/bench/index.json')).json()) {
    const b = await (await fetch('/bench/' + clip.file)).arrayBuffer(), d = new Int16Array(b, 44, (b.byteLength - 44) >> 1), x = Float32Array.from(d, v => v / 32768);
    for (let a = 0, w = 0; a + 15600 <= x.length && w < 12; a += 7800, w++) {
      const s = x.slice(a, a + 15600), N = normalise(s); if (N.rms < 1e-4) continue;
      // The same sound further away: quieter speech or laughter over steady room noise 10 dB below it.
      const far = level => { const r = rng(w + 7), y = N.samples.map(v => v * level / 0.08 + (r() + r() + r() - 1.5) * 2 * level * 0.316); return [...score(y), ...score(normalise(y).samples)]; }, f = describe(s); if (!f) continue;
      out.push([clip.label, clip.fold, clip.file, w, +N.rms.toFixed(5), ...score(s), ...score(N.samples), ...far(0.005), ...far(0.0015), f.bursts, f.rate, f.irregular, f.depth, f.voiced, f.f0, f.bright, f.active].map(v => typeof v === 'number' ? +v.toFixed(4) : v ?? '').join(','));
    }
  }
  document.getElementById('out').textContent = out.join('\n'); document.getElementById('state').textContent = 'Done';
} catch (e) { document.getElementById('state').textContent = 'ERROR ' + e.message; }
