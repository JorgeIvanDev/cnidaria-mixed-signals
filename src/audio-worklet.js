// Runs on the audio thread, so capture does not depend on how busy the main thread is.
class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; this.frame = 0; }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    if (!this.n) this.frame = currentFrame;
    else if (currentFrame !== this.frame + this.n) { this.n = 0; this.frame = currentFrame; }
    this.buf.set(ch, this.n); this.n += ch.length;
    if (this.n >= this.buf.length) { const out = this.buf; this.port.postMessage({ samples: out, frame: this.frame }, [out.buffer]); this.buf = new Float32Array(2048); this.n = 0; }
    return true;
  }
}
registerProcessor('ms-capture', Capture);
