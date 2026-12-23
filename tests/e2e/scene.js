// A fake camera and microphone: drawn people on a canvas and generated sound. Faces really are far, close, moving or
// hidden in the picture, so a detector (mock or real) has to find them. No real person is represented.
import { drawPerson, scene, voiceTrack } from '/src/lab/synth.js';
export const HAIR = ['rgb(110,20,20)', 'rgb(20,95,35)', 'rgb(25,35,130)', 'rgb(105,20,110)', 'rgb(110,95,15)'], ROLL = [10, -10, 20, -20, 0];
const cfg = window.__scene; const clock = () => window.__t0 ? (performance.now() - window.__t0) / 1000 : 0;
export const speaking = t => t > 6 && Math.sin(t * 7.3) + Math.sin(t * 4.1 + 1) > 0.55; // irregular, so the delay is unambiguous
// path: [[from second, to second, new x], …]
const place = (p, t) => { let x = p.x; for (const [a, b, to] of p.path || []) x += (to - x) * Math.min(1, Math.max(0, (t - a) / (b - a))); return x; };
let still = null;
const fake = async want => {
  window.__asked = want; const W = cfg.w || 1280, H = cfg.h || 720, c = Object.assign(document.createElement('canvas'), { width: W, height: H }), g = c.getContext('2d');
  const paint = () => { const t = clock(); if (cfg.freeze && t >= cfg.freeze[0] && t < cfg.freeze[1]) return; scene(g, W, H); cfg.people.forEach((p, i) => { if (t < (p.from || 0) || t >= (p.until ?? 1e9)) return; const laugh = p.laughs && t > 16 && t < 24, h = p.h || 460; drawPerson(g, { x: place(p, t) * W, y: (p.y ?? 0.2) * H, h, hair: HAIR[i], roll: ROLL[i], shirt: p.shirt, mouth: laugh ? 0.9 : p.talks && speaking(t) ? 0.7 : 0.05, lid: 1 }); }); };
  paint(); clearInterval(still); still = setInterval(paint, 33);
  const stream = c.captureStream(30), A = new (window.AudioContext || window.webkitAudioContext)(), out = A.createMediaStreamDestination(); await A.resume().catch(() => {});
  const hiss = A.createBufferSource(), hb = A.createBuffer(1, A.sampleRate * 2, A.sampleRate), d = hb.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = (Math.random() - 0.5) * 0.004; hiss.buffer = hb; hiss.loop = true; hiss.connect(out); hiss.start();
  // One continuous voice, opened and closed with the drawn mouth.
  const v = A.createBufferSource(), y = voiceTrack([{ t: 0, dur: 2, f0: 170, noise: 0.05 }], 2, 16000), vb = A.createBuffer(1, y.length, 16000); vb.getChannelData(0).set(y); v.buffer = vb; v.loop = true; const gate = A.createGain(); gate.gain.value = 0; v.connect(gate); gate.connect(out); v.start();
  setInterval(() => { const t = clock(); gate.gain.setTargetAtTime(cfg.people.some(p => p.talks) && speaking(t) ? 0.6 : 0, A.currentTime, 0.01); }, 15);
  stream.addTrack(out.stream.getAudioTracks()[0]); return stream;
};
// On the prototype: WebKit can discard an override set on navigator.mediaDevices itself, and then asks for a real camera.
Object.defineProperty(MediaDevices.prototype, 'getUserMedia', { value: fake, configurable: true });
