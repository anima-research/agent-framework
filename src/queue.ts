import type { ProcessEvent, ProcessQueue } from './types/index.js';

/**
 * Process queue for the framework.
 * ProcessEvents from external sources and internal operations flow through here.
 */
export class ProcessQueueImpl implements ProcessQueue {
  private queue: ProcessEvent[] = [];
  private closed = false;
  private wake?: () => void;

  /**
   * Push a process event to the queue.
   */
  push(event: ProcessEvent): void {
    if (this.closed) {
      throw new Error('Queue is closed');
    }

    if (event.type === 'external-message') {
      // User input stays ahead of queued internal work, but joins the end of
      // the external-message lane so rapid messages retain arrival order.
      const firstInternal = this.queue.findIndex((queued) => queued.type !== 'external-message');
      if (firstInternal === -1) {
        this.queue.push(event);
      } else {
        this.queue.splice(firstInternal, 0, event);
      }
    } else {
      this.queue.push(event);
    }
    this.wake?.();
  }

  /**
   * Resolves at the next push or close, at once if an event is queued or the
   * queue is closed, and after `ms` at the latest. One caller at a time.
   */
  async waitForPush(ms: number): Promise<void> {
    if (this.queue.length > 0 || this.closed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
    this.wake = undefined;
  }

  /**
   * Try to pop a process event without waiting.
   * Returns null if queue is empty.
   */
  tryPop(): ProcessEvent | null {
    return this.queue.shift() ?? null;
  }

  /**
   * Peek at the next process event without removing it.
   */
  peek(): ProcessEvent | null {
    return this.queue[0] ?? null;
  }

  /**
   * Get current queue depth.
   */
  get depth(): number {
    return this.queue.length;
  }

  /**
   * Check if queue is empty.
   */
  get isEmpty(): boolean {
    return this.queue.length === 0;
  }

  /**
   * Clear all events from the queue.
   */
  clear(): void {
    this.queue = [];
  }

  /**
   * Close the queue. Ends a wait for a push.
   */
  close(): void {
    this.closed = true;
    this.wake?.();
  }

  /**
   * Check if queue is closed.
   */
  get isClosed(): boolean {
    return this.closed;
  }
}
