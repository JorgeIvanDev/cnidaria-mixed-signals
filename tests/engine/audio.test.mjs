import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioPipeline, PitchTracker, Resampler, Windower, YAMNET_SAMPLES, level, readScores } from '../../src/engine/audio.js';
import { denoise, noiseProfile } from '../../src/engine/denoise.js';
import { H as V05 } from '../../src/helpers.js';
import { tone, voice, rms, rng } from './synthetic.mjs';
const db = x => 20 * Math.log10(x), gain = (f, sr) => { const x = tone(f, sr, sr), y = new Resampler(sr).push(x).samples; return db(rms(y.subarray(400)) / rms(x)); };

test('pitch is right from 80 to 1000 Hz at 44.1 and 48 kHz, for tones and harmonic voices', () => {
  for (const sr of [44100, 48000]) { const p = new PitchTracker(sr);
    for (const f of [80, 120, 220, 350, 450, 520, 700, 900, 1000]) for (const make of [tone, voice]) { const got = p.estimate(make(f, sr, 4096)).pitch; assert.ok(Math.abs(got / f - 1) < 0.01, `${make.name} ${f} Hz @${sr}: ${got}`); } }
});
test('V0.5 halves pitch above 400 Hz (defect reference)', () => { assert.ok(Math.abs(V05.audio(voice(700, 48000, 4096), 48000).pitch - 350) < 2); });
test('no pitch is claimed for noise, quiet, or out-of-range tones', () => {
  const p = new PitchTracker(48000), r = rng(7), noise = Float32Array.from({ length: 4096 }, () => 0.4 * (r() - 0.5));
  assert.equal(p.estimate(noise).pitch, null); assert.equal(p.estimate(tone(200, 48000, 4096, 0.001)).reason, 'too quiet for pitch'); assert.equal(p.estimate(tone(2000, 48000, 4096)).reason, 'outside voice range');
});
test('a dead microphone is missing data; DC offset is not sound', () => {
  assert.equal(level(new Float32Array(4096)).db, null); assert.equal(V05.audio(new Float32Array(4096), 48000).db, -100);
  assert.ok(level(Float32Array.from({ length: 4096 }, (_, i) => 0.2 + (i % 2 ? 1e-5 : -1e-5))).db < -90);
  assert.ok(Math.abs(level(tone(1000, 48000, 4800, 1)).db + 3.01) < 0.02);
});
test('resampler: flat passband and at least 60 dB alias rejection', () => {
  for (const sr of [44100, 48000]) { for (const f of [100, 1000, 6000]) assert.ok(Math.abs(gain(f, sr)) < 0.1, `${f}@${sr} ${gain(f, sr)}`); for (const f of [9000, 10000, 12000, 15000]) assert.ok(gain(f, sr) < -60, `${f}@${sr} ${gain(f, sr)}`); }
  const x = tone(10000, 48000, 48000); assert.ok(db(rms(V05.resample(x, 48000)) / rms(x)) > -7, 'V0.5 reference');
});
test('resampler: chunking does not change the output', () => {
  const x = voice(300, 44100, 20000), whole = new Resampler(44100).push(x).samples, r = new Resampler(44100), parts = [], rand = rng(3);
  for (let i = 0; i < x.length;) { const n = 1 + Math.floor(rand() * 3000); parts.push(...r.push(x.subarray(i, i + n)).samples); i += n; }
  assert.deepEqual(parts, [...whole]);
});
test('resampler upsamples 8 kHz Bluetooth input and passes 16 kHz through', () => {
  const y = new Resampler(8000).push(tone(500, 8000, 8000)).samples; assert.ok(Math.abs(y.length - 16000) < 60); assert.ok(Math.abs(db(rms(y.subarray(200)) / 0.2121)) < 0.1);
  const x = tone(500, 16000, 100); assert.deepEqual(new Resampler(16000).push(x).samples, x);
});
test('windows overlap by half, so any 0.45 s event is whole in some window', () => {
  const ws = new Windower().push(new Float32Array(16000 * 6)); assert.equal(ws[1].start - ws[0].start, YAMNET_SAMPLES / 2);
  for (let s = 0; s < 4 * 16000; s += 97) assert.ok(ws.some(w => w.start <= s && w.end >= s + 0.45 * 16000));
});
test('pipeline timestamps follow the audio clock despite late callbacks', () => {
  const p = new AudioPipeline(48000), r = rng(5), out = [];
  for (let i = 0; i < 200; i++) out.push(...p.push(new Float32Array(2048), i * 2048, 2 + (i + 1) * 2048 / 48000 + (i % 10 ? r() * 0.1 : 0)));
  assert.equal(p.gaps, 0); for (let i = 1; i < out.length; i++) assert.ok(Math.abs(out[i].start - out[i - 1].start - 0.4875) < 1e-6); assert.ok(Math.abs(out[0].start - 2) < 0.002);
});
test('lost audio starts a new window instead of splicing across the gap', () => {
  const p = new AudioPipeline(48000), out = []; let f = 0;
  for (let i = 0; i < 60; i++) { if (i === 15) f += 48000; out.push(...p.push(new Float32Array(2048), f, (f + 2048) / 48000)); f += 2048; }
  const lost = [15 * 2048 / 48000, 15 * 2048 / 48000 + 1]; assert.equal(p.gaps, 1); assert.equal(p.lost, 48000); assert.ok(out.length > 0);
  for (const w of out) assert.ok(w.end <= lost[0] + 1e-3 || w.start >= lost[1] - 1e-3);
});
const seg = o => ({ classifications: [{ categories: Object.entries(o).map(([categoryName, score]) => ({ categoryName, score })) }] });
test('scores: padded remainder is ignored, missing laughter is null, baby laughter excluded', () => {
  const two = [seg({ Speech: 0.9, Laughter: 0.01 }), seg({ Silence: 1, Laughter: 0 })];
  assert.equal(readScores(two).top, 'Speech'); assert.equal(V05.classify(two).top, 'Silence');
  assert.equal(readScores([seg({ Speech: 0.9 })]).score, null); assert.equal(readScores([seg({ 'Baby laughter': 0.9, Giggle: 0.2 })]).score, 0.2); assert.equal(readScores([]), null);
});
test('scores report the strongest sound that could be mistaken for a laugh', () => { assert.equal(readScores([seg({ Laughter: 0.05, Cough: 0.6, Sniff: 0.1 })]).rival, 0.6); });
test('noise reduction: transparent without a profile, cuts steady noise, keeps the voice', () => {
  const r = rng(3), hiss = n => Float32Array.from({ length: n }, () => 0.02 * (r() - 0.5)), prof = noiseProfile([hiss(16000)]), v = voice(300, 16000, 15600), none = denoise(v, new Float32Array(257));
  assert.ok(v.every((x, i) => Math.abs(x - none[i]) < 1e-5)); assert.equal(denoise(v, null), v); assert.equal(noiseProfile([]), null);
  assert.ok(db(rms(denoise(hiss(15600), prof)) / rms(hiss(15600))) < -14); assert.ok(Math.abs(db(rms(denoise(v, prof)) / rms(v))) < 0.5);
});
