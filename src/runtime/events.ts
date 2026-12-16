export interface ButlerEvent {
  type: string;
  atMs: number;
  data: Record<string, unknown>;
}

export type EventListener = (event: ButlerEvent) => void;

/** Process-local fan-out for service events. Listeners must never break the service, so errors are swallowed. */
export class EventBus {
  private readonly listeners = new Set<EventListener>();

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  emit(type: string, data: Record<string, unknown>): void {
    const event: ButlerEvent = { type, atMs: Date.now(), data };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not affect the control plane.
      }
    }
  }
}
