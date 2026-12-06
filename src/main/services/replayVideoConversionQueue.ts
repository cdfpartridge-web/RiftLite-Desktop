import { GameplayMaintenanceDeferredError } from "./gameplayMaintenanceScheduler.js";
import { setTimeout as delay } from "node:timers/promises";

/** Finishing a VOD may span several matches. Keep its original files while
 * interrupting an encoding attempt and retrying in the next idle window. */
export class ReplayVideoConversionQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private pending = 0;
  private active?: AbortController;

  constructor(private readonly isIdle: () => boolean, private readonly pollMs = 250) {}

  run<T>(convert: (signal: AbortSignal) => Promise<T>, maintenance = false): Promise<T> {
    // Startup recovery owns the maintenance scheduler while it runs. Yield
    // that slot instead of waiting inside it for gameplay or a different job.
    if (maintenance && this.pending) return Promise.reject(new GameplayMaintenanceDeferredError());
    this.pending++;
    const job = this.tail.then(() => this.runWhenIdle(convert, maintenance)).finally(() => { this.pending--; });
    this.tail = job.then(() => undefined, () => undefined);
    return job;
  }

  interrupt(): void {
    this.active?.abort();
  }

  dispose(): void {
    this.lifetime.abort();
    this.interrupt();
  }

  private async runWhenIdle<T>(convert: (signal: AbortSignal) => Promise<T>, maintenance: boolean): Promise<T> {
    for (;;) {
      this.lifetime.signal.throwIfAborted();
      if (this.isIdle()) {
        const controller = new AbortController();
        this.active = controller;
        const timer = setInterval(() => {
          if (!this.isIdle()) controller.abort();
        }, this.pollMs);
        try {
          return await convert(controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally {
          clearInterval(timer);
          this.active = undefined;
        }
      }
      if (maintenance) throw new GameplayMaintenanceDeferredError();
      await delay(this.pollMs, undefined, { signal: this.lifetime.signal });
    }
  }
}
