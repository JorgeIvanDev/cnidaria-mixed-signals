// Runs vision off the main thread where the browser can, on it where it cannot. Same interface either way.
import * as core from './vision-core.js';
export const VISION_RUNTIME = core.VISION_RUNTIME;
export const FACE_INPUT = 256;
const STALLED = 60000; // ms without progress while loading

export class Vision {
  constructor() { this.worker = null; this.wait = new Map(); this.id = 0; this.where = null; this.busy = false; this.canvas = null; }
  /** `stage` is told what is being loaded, so a slow download looks different from a hang. */
  async init(count, stage = () => {}) {
    if (this.where !== 'main') try {
      if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') throw Error('not supported');
      if (!this.worker) {
        this.worker = new Worker(new URL('./vision-worker.js', import.meta.url));
        this.worker.onmessage = ({ data }) => { const w = this.wait.get(data.id); if (data.stage) { w?.stage?.(data.stage); return; } this.wait.delete(data.id); data.error ? w?.no(Error(data.error)) : w?.ok(data.result); };
        this.worker.onerror = e => { e.preventDefault?.(); for (const w of this.wait.values()) w.no(Error(e.message || 'worker error')); this.wait.clear(); };
      }
      const image = await createImageBitmap(this.blank()), r = await this.ask({ type: 'init', count, image }, [image], STALLED, stage);
      if (!r.face && !r.pose) throw Error(r.errors.face || r.errors.pose || 'no model');
      this.where = 'worker'; return r;
    } catch (e) { this.reason = String(e?.message || e); this.worker?.terminate(); this.worker = null; this.wait.clear(); }
    this.where = 'main'; return core.init(count, this.blank(), stage);
  }
  blank() { const c = document.createElement('canvas'); c.width = c.height = 64; c.getContext('2d').fillRect(0, 0, 64, 64); return c; }
  ask(message, transfer, ms, stage) {
    const id = ++this.id;
    return new Promise((ok, no) => { let timer; const arm = () => { clearTimeout(timer); timer = setTimeout(() => { this.wait.delete(id); no(Error('vision worker timed out')); }, ms); }; arm(); this.wait.set(id, { stage: name => { arm(); stage?.(name); }, ok: v => { clearTimeout(timer); ok(v); }, no: e => { clearTimeout(timer); no(e); } }); this.worker.postMessage({ ...message, id }, transfer); });
  }
  /** `crop` {x, y, side} for a face crop, or null for the whole frame. */
  async run(kind, video, crop, now) {
    this.busy = true;
    try {
      const size = crop ? FACE_INPUT : null, w = size || video.videoWidth, h = size || video.videoHeight, c = this.canvas ||= document.createElement('canvas');
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      const g = c.getContext('2d'); if (crop) { g.fillStyle = '#777'; g.fillRect(0, 0, w, h); }
      if (crop) {
        // Clip to the frame ourselves: browsers have differed when the source rectangle leaves the video.
        const x0 = Math.max(0, crop.x), y0 = Math.max(0, crop.y), x1 = Math.min(video.videoWidth, crop.x + crop.side), y1 = Math.min(video.videoHeight, crop.y + crop.side), k = size / crop.side;
        if (x1 - x0 > 1 && y1 - y0 > 1) g.drawImage(video, x0, y0, x1 - x0, y1 - y0, (x0 - crop.x) * k, (y0 - crop.y) * k, (x1 - x0) * k, (y1 - y0) * k);
      } else g.drawImage(video, 0, 0, w, h);
      if (this.where === 'main') return core.run(kind, c, now);
      const image = await createImageBitmap(c); return await this.ask({ type: 'run', kind, image, now }, [image], 5000);
    } finally { this.busy = false; }
  }
  close() { this.worker?.terminate(); this.worker = null; this.wait.clear(); if (this.where === 'main') core.close(); this.where = null; }
}
