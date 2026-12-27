import { describe, expect, it } from "vitest";
import { RunBudget } from "./run-budget";

describe("RunBudget", () => {
  it("admits parallel helpers, then rechecks reservations after their usage arrives", async () => {
    const budget = new RunBudget(1);
    const signal = new AbortController().signal;
    // A high-priced call makes further helpers serialize near the limit.
    expect(await budget.acquire(false, signal)).toBe(true);
    expect(await budget.acquire(false, signal)).toBe(true);
    budget.settle(0.45);
    const queued = budget.acquire(false, signal);
    budget.settle(0.45);
    expect(await queued).toBe(false);
    expect(await budget.acquire(true, signal)).toBe(true);
    budget.settle(0.1);
    expect(await budget.acquire(true, signal)).toBe(false);
  });

  it("releases unused holds, including on unpriced calls, without losing earlier spend", async () => {
    const budget = new RunBudget(5);
    const signal = new AbortController().signal;
    await budget.acquire(false, signal);
    budget.settle(3);
    await budget.acquire(false, signal);
    const queued = budget.acquire(false, signal);
    budget.settle();
    expect(await queued).toBe(true);
    budget.settle(2);
    expect(budget.reached(true)).toBe(true);
  });

  it("stops waiting for another helper when its deadline fires", async () => {
    const budget = new RunBudget(5);
    const cancel = new AbortController();
    await budget.acquire(false, cancel.signal);
    budget.settle(3);
    await budget.acquire(false, cancel.signal);
    const queued = budget.acquire(false, cancel.signal);
    cancel.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    budget.settle();
  });
});
