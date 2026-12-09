// src/core/event-bus.js

export class EventBus {
  constructor() {
    this.listeners = new Map();
    this.disposed = false;
  }

  on(event, handler) {
    if (this.disposed) return () => {};
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    const set = this.listeners.get(event);
    if (set) set.delete(handler);
  }

  emit(event, payload) {
    if (this.disposed) return;
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(payload);
      } catch (err) {
        console.error('[EventBus] handler error:', err);
      }
    }
  }

  clear() {
    this.listeners.clear();
    this.disposed = true;
  }
}