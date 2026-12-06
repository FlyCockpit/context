import { describe, expect, it } from "vitest";

import { createDeferredQueue } from "./deferred-queue";

describe("createDeferredQueue", () => {
  it("buffers calls until attach, replays in FIFO order, and enforces maxPending", () => {
    const queue = createDeferredQueue<string[]>(2);
    queue.run((target) => target.push("first"));
    queue.run((target) => target.push("second"));
    queue.run((target) => target.push("third"));
    expect(queue.pendingCount).toBe(2);

    const out: string[] = [];
    queue.attach(out);
    expect(queue.pendingCount).toBe(0);
    expect(out).toEqual(["second", "third"]);

    queue.run((target) => target.push("fourth"));
    expect(out).toEqual(["second", "third", "fourth"]);
  });
});
