import { EventEmitter } from 'node:events';

export interface VigilEvent {
  type: string;
  orgId: string;
  ts: number;
  data: Record<string, unknown>;
}

/** In-process pub/sub used to decouple monitoring, incidents, alerting and live streaming. */
export class EventBus {
  private em = new EventEmitter();
  constructor() {
    this.em.setMaxListeners(0);
  }
  emit(e: Omit<VigilEvent, 'ts'>): VigilEvent {
    const full: VigilEvent = { ...e, ts: Date.now() };
    for (const fn of this.em.listeners('event') as Array<(e: VigilEvent) => void>) {
      try {
        fn(full);
      } catch {
        /* a failing subscriber must never break the publisher */
      }
    }
    return full;
  }
  on(fn: (e: VigilEvent) => void): () => void {
    this.em.on('event', fn);
    return () => this.em.off('event', fn);
  }
}
