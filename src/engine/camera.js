// Notices when the camera stops sending pictures.

/**
 * Phones freeze the picture after a call, an alarm or a change of audio route while everything else carries on, and
 * desktop WebKit does it now and then right after starting. Without this check a scan would go on, measuring nothing
 * and blaming "no face". All times are scan times.
 */
export class CameraWatch {
  constructor({ limit = 1.5, patience = 2, attempts = 8 } = {}) { Object.assign(this, { limit, patience, attempts, last: 0, since: null, tries: 0, tried: 0, lost: 0, freezes: 0 }); }
  get frozen() { return this.since !== null; }
  /** A picture arrived. Returns whether to use it: a single picture after a freeze can be the old one shown again. */
  frame(t) {
    const gap = t - this.last; this.last = t; if (!this.frozen) return true;
    if (gap > 1) return false;
    this.lost += t - this.since; this.since = null; return true;
  }
  /** Call often. Returns the number of the restart attempt that is due now, or null. */
  check(t) {
    if (!this.frozen) { if (t - this.last < this.limit) return null; this.since = this.last; this.freezes++; this.tries = 0; this.tried = -Infinity; }
    // A picture just came: do not disturb it. If no other follows within a second, that restart stalled; otherwise give it time.
    if (t - this.last < 1 || (this.last <= this.tried && t - this.tried < this.patience) || this.tries >= this.attempts) return null;
    this.tried = t; return ++this.tries;
  }
  /** Whether every attempt was used without success. */
  get lostForGood() { return this.frozen && this.tries >= this.attempts; }
  /** The system itself paused the camera; that is reported separately. */
  hold(t) { if (this.frozen) { this.lost += t - this.since; this.since = null; } this.last = t; }
  /** Seconds without pictures so far. */
  total(t) { return this.lost + (this.frozen ? t - this.since : 0); }
}

/**
 * Whether two samples of raw pixels come from different pictures. Every new camera picture carries fresh noise, so equal
 * samples mean the same picture. Works in browsers that do not announce new frames, or stop doing so.
 */
export function differs(a, b) { if (!a || !b || a.length !== b.length) return true; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true; return false; }
