import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioHistory, LevelCurve, JumpGuard, estimateLag, frameTime } from '../../src/engine/sync.js';
import { rng, tone } from './synthetic.mjs';
const talk = t => Math.max(0, Math.sin(t * 7.3) + Math.sin(t * 4.1 + 1) - 0.4);

test('audio is read back at the exact moment asked for', () => {
  const h = new AudioHistory(48000), x = Float32Array.from({ length: 96000 }, (_, i) => i); for (let i = 0; i < x.length; i += 2048) h.push(x.subarray(i, i + 2048), 5 + i / 48000);
  const b = h.around(6, 4096); assert.equal(b[2048], 48000); assert.equal(h.around(7.05, 4096), null); assert.equal(h.around(3, 4096), null);
});
test('nothing is read across a gap', () => { const h = new AudioHistory(48000); h.push(new Float32Array(48000).fill(1), 0); h.push(new Float32Array(4800).fill(2), 3); assert.equal(h.around(3.05, 2000)[0], 2); assert.equal(h.around(3.0, 4096), null); assert.equal(h.around(0.5, 100), null); });
test('mouth-to-sound delay is recovered to within one step, at uneven camera rates', () => {
  for (const delay of [-0.12, 0, 0.08, 0.2]) {
    const r = rng(4), c = new LevelCurve(16000), x = Float32Array.from({ length: 16000 * 15 }, (_, i) => talk(i / 16000 - delay) * Math.sin(i)); c.push(x, 0); const mouth = []; for (let t = 0; t < 15; t += 0.05 + 0.05 * r()) mouth.push({ t, v: talk(t) + 0.1 * (r() - 0.5) });
    const l = estimateLag(c.points, mouth); assert.ok(l && Math.abs(l.seconds - delay) < 0.02, `${delay}: ${l?.seconds}`);
  }
});
test('no delay is claimed for unrelated, still, short or perfectly regular movement', () => {
  const r = rng(8), c = new LevelCurve(16000); c.push(Float32Array.from({ length: 16000 * 15 }, (_, i) => talk(i / 16000) * Math.sin(i)), 0); const at = f => Array.from({ length: 200 }, (_, i) => ({ t: i * 0.07, v: f(i * 0.07) }));
  assert.equal(estimateLag(c.points, at(() => r())), null); assert.equal(estimateLag(c.points, at(() => 0.1)), null); assert.equal(estimateLag(c.points, at(talk).slice(0, 20)), null);
  const beat = t => Math.max(0, Math.sin(2 * Math.PI * 5 * t)), p = new LevelCurve(16000); p.push(Float32Array.from({ length: 16000 * 15 }, (_, i) => beat(i / 16000) * Math.sin(i)), 0); assert.equal(estimateLag(p.points, at(beat)), null);
});
test('frame time prefers capture time and rejects nonsense', () => { assert.deepEqual(frameTime({ captureTime: 980, presentationTime: 990 }, 1000), { at: 980, source: 'captureTime' }); assert.equal(frameTime({ captureTime: 5e9 }, 1000).source, 'callback'); assert.equal(frameTime(undefined, 1000).at, 1000); });
test('a one-frame jump is withheld; a real turn is accepted on the next frame', () => {
  const j = new JumpGuard(), go = (v, t) => j.check({ headYaw: v }, t); for (let i = 0; i < 5; i++) assert.deepEqual(go(2, i / 15), []);
  assert.deepEqual(go(60, 0.34), ['headYaw']); assert.deepEqual(go(3, 0.4), []); assert.deepEqual(go(50, 0.47), ['headYaw']); assert.deepEqual(go(55, 0.53), []); assert.deepEqual(go(56, 0.6), []);
});
