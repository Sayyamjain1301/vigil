export class RateLimiter {
  private buckets = new Map<string, { count: number; reset: number }>();
  private sweeper: NodeJS.Timeout;
  constructor() {
    this.sweeper = setInterval(() => {
      const t = Date.now();
      for (const [k, v] of this.buckets) if (v.reset <= t) this.buckets.delete(k);
    }, 30_000);
    this.sweeper.unref();
  }
  /** Fixed-window counter. Returns headers-ready numbers. */
  hit(key: string, limit: number, windowMs = 60_000) {
    const t = Date.now();
    let b = this.buckets.get(key);
    if (!b || b.reset <= t) {
      b = { count: 0, reset: t + windowMs };
      this.buckets.set(key, b);
    }
    b.count++;
    return { allowed: b.count <= limit, limit, remaining: Math.max(0, limit - b.count), resetS: Math.ceil((b.reset - t) / 1000) };
  }
  close() { clearInterval(this.sweeper); }
}
