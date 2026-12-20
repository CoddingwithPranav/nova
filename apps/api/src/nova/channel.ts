/**
 * A one-reader queue of events.
 *
 * The agent loop yields its own events, but the confirmation gate has to emit
 * one from *inside* a dependency — `deps.confirm` is an ordinary promise, and
 * while it is pending the loop is blocked, so anything it wants to say cannot
 * come out of the loop's own generator. Both sources push here instead and the
 * route drains one stream.
 *
 * Deliberately tiny: push, close, fail, drain. Anything more would be a queue,
 * and the lab already has one of those for work that outlives a request.
 */
export class Channel<T> {
  private readonly queue: T[] = [];
  private waiting: ((value: IteratorResult<T>) => void) | null = null;
  private failure: unknown = null;
  private closed = false;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value, done: false });
      return;
    }
    this.queue.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiting;
    if (waiter) {
      this.waiting = null;
      waiter({ value: undefined as never, done: true });
    }
  }

  /**
   * End the stream with an error.
   *
   * Queued values are kept: a failure after three events still owes the reader
   * those three, and dropping them would lose the very tool results that
   * explain the failure.
   */
  fail(error: unknown): void {
    if (this.closed) return;
    this.failure = error ?? new Error('The stream failed');
    this.close();
  }

  async *drain(): AsyncGenerator<T> {
    for (;;) {
      if (this.queue.length > 0) {
        yield this.queue.shift() as T;
        continue;
      }
      if (this.closed) {
        if (this.failure) throw this.failure;
        return;
      }
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiting = resolve;
      });
      if (next.done) {
        if (this.failure) throw this.failure;
        return;
      }
      yield next.value;
    }
  }
}
