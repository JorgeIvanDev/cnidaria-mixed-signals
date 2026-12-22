// Shares the main thread between models. V0.5 ran face and pose back to back in the same frame every
// 140 ms whatever they cost. With 80 ms models that took 99% of wall time in a browser test.
export class Scheduler {
  /** `hz`: desired rate. `duty`: largest share of wall time the model may use. */
  constructor(tasks = { face: { hz: 15, duty: 0.4 }, pose: { hz: 5, duty: 0.2 } }) {
    this.tasks = Object.entries(tasks).map(([name, t]) => ({ name, ...t, cost: 0, runs: 0, last: -Infinity, enabled: true, failures: 0 }));
  }
  get(name) { return this.tasks.find(t => t.name === name); }
  interval(t) { return Math.max(1000 / t.hz, t.cost / t.duty); }
  /** At most one model per frame: the most overdue one. */
  next(now) {
    let best = null, score = 1;
    for (const t of this.tasks) {
      if (!t.enabled) continue;
      const s = (now - t.last) / this.interval(t);
      if (s >= score && (!best || s > score)) { best = t; score = s; }
    }
    return best?.name ?? null;
  }
  done(name, start, cost) {
    const t = this.get(name); t.last = start; t.runs++; t.failures = 0;
    // First run includes shader/graph warm-up, so it does not seed the average.
    t.cost = t.runs <= 2 ? Math.min(cost, 200) : t.cost + 0.2 * (cost - t.cost);
  }
  /** Returns true once a model has failed repeatedly and should be reported as failed. */
  failed(name, now, limit = 3) { const t = this.get(name); t.last = now; if (++t.failures >= limit) t.enabled = false; return !t.enabled; }
  stats() { return Object.fromEntries(this.tasks.map(t => [t.name, { runs: t.runs, costMs: Math.round(t.cost * 10) / 10, targetHz: Math.round(10000 / this.interval(t)) / 10 }])); }
}
