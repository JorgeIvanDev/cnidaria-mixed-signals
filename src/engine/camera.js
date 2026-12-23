// Notices when the camera stops sending pictures.
const REMEDIES = ['play', 'reconnect'];

/**
 * Phones freeze the picture after a call, an alarm or a change of audio route while everything else carries on.
 * Without this check a scan would go on for minutes, measuring nothing and blaming "no face". All times are scan times.
 */
export class CameraWatch {
  constructor({ limit = 1.5, patience = 2.5 } = {}) { this.limit = limit; this.patience = patience; this.last = 0; this.since = null; this.tries = 0; this.next = 0; this.lost = 0; this.freezes = 0; }
  get frozen() { return this.since !== null; }
  /** A picture arrived. Returns whether to use it: a single picture after a freeze can be the old one shown again. */
  frame(t) {
    const gap = t - this.last; this.last = t; if (!this.frozen) return true;
    if (gap > 1) return false;
    this.lost += t - this.since; this.since = null; return true;
  }
  /** Call often. Returns the next remedy to try, or null. */
  check(t) {
    if (!this.frozen) { if (t - this.last < this.limit) return null; this.since = this.last; this.freezes++; this.tries = 0; this.next = t; }
    if (t < this.next || this.tries >= REMEDIES.length) return null;
    this.next = t + this.patience; return REMEDIES[this.tries++];
  }
  /** The system itself paused the camera; that is reported separately. */
  hold(t) { if (this.frozen) { this.lost += t - this.since; this.since = null; } this.last = t; }
  /** Seconds without pictures so far. */
  total(t) { return this.lost + (this.frozen ? t - this.since : 0); }
}
