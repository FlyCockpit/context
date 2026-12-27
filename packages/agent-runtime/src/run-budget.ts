/**
 * One ledger per investigation. USD is reported after a call. Hold 10% for
 * the master's final answer and reserve a share for each outstanding request.
 * Near the boundary helpers wait for actual charges before claiming another
 * slot. The last admitted request can still cost more than the balance.
 */
export class RunBudget {
  private readonly limit: number;
  private readonly reserve: number;
  private spentUsd = 0;
  private estimate = 0;
  private pending = 0;
  private readonly waiters = new Set<() => void>();

  constructor(usd: number) {
    this.limit = Math.max(1, Math.round(usd * 1e6));
    this.reserve = Math.ceil(this.limit / 10);
  }

  private get spentMicros() {
    // Sum before rounding, as in the run ledger. Sub-micro charges add up.
    return Math.round(this.spentUsd * 1e6);
  }

  reached(final: boolean): boolean {
    return this.spentMicros >= (final ? this.limit : Math.max(1, this.limit - this.reserve));
  }

  /** Check and reserve in one synchronous section, including on provider retries. */
  async acquire(final: boolean, signal: AbortSignal) {
    while (!this.reached(final)) {
      signal.throwIfAborted();
      // Reserve at least the largest price seen so far for each helper still in flight.
      const share = Math.max(this.reserve, this.estimate);
      if (
        !this.pending ||
        this.spentMicros + (this.pending + 1) * share <= this.limit - this.reserve
      ) {
        this.pending++;
        return true;
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiters.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
    return false;
  }

  settle(costUsd?: number) {
    this.pending--;
    if (costUsd !== undefined && costUsd > 0) {
      this.spentUsd += costUsd;
      this.estimate = Math.max(this.estimate, Math.ceil(costUsd * 1e6));
    }
    for (const wake of this.waiters) wake();
  }
}
