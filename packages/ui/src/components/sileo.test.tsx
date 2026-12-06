import { isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// The facade must never pull sileo in eagerly. If it did, this mock would be
// the module it got — and the test below asserting no direct call would fail.
vi.mock("sileo", () => {
  throw new Error("sileo must only be loaded through the lazy sileo-toaster chunk");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const backend = () => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  action: vi.fn(),
  promise: vi.fn(),
  dismiss: vi.fn(),
  clear: vi.fn(),
});

describe("toast facade", () => {
  it("queues toasts fired before the viewport loads and flushes them on attach", async () => {
    vi.stubGlobal("window", {});
    const { invokeToastAction, toast, toastQueue } = await import("./sileo");
    const onClick = vi.fn();

    toast.success("Saved");
    const errorId = toast.error("Failed", { duration: 5000, action: { label: "Retry", onClick } });
    toast.message("Heads up");
    expect(toastQueue.pendingCount).toBe(3);

    const real = backend();
    toastQueue.attach(real as never);

    expect(real.success).toHaveBeenCalledWith({ id: expect.any(String), title: "Saved" });
    const errorCall = real.error.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(errorCall).toMatchObject({
      id: errorId,
      title: "Failed",
      duration: 5000,
    });
    expect(errorCall).not.toHaveProperty("button");
    expect(errorCall).toHaveProperty("description");
    invokeToastAction(errorId);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(real.show).toHaveBeenCalledWith({ id: expect.any(String), title: "Heads up" });

    toast.clear();
    expect(real.clear).toHaveBeenCalledTimes(1);
    invokeToastAction(errorId);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("caps retained action callbacks when queued before attach and removes dismissed callbacks", async () => {
    vi.stubGlobal("window", {});
    const { invokeToastAction, toast, toastQueue } = await import("./sileo");

    const callbacks = Array.from({ length: 75 }, () => vi.fn());
    const ids = callbacks.map((onClick, idx) =>
      toast.error(`Error ${idx}`, { action: { label: "Retry", onClick } }),
    );
    expect(toastQueue.pendingCount).toBe(50);

    // Oldest callbacks past the cap were evicted and do not fire.
    invokeToastAction(ids[0] ?? "");
    invokeToastAction(ids[24] ?? "");
    expect(callbacks[0]).not.toHaveBeenCalled();
    expect(callbacks[24]).not.toHaveBeenCalled();

    // Most recent retained callbacks still fire, and dismiss removes a callback immediately.
    invokeToastAction(ids[25] ?? "");
    expect(callbacks[25]).toHaveBeenCalledTimes(1);

    toast.dismiss(ids[74] ?? "");
    invokeToastAction(ids[74] ?? "");
    expect(callbacks[74]).not.toHaveBeenCalled();
  });

  it("gives every toast its own id so two toasts stack instead of merging", async () => {
    // sileo defaults every toast to id "sileo-default" and replaces in place.
    vi.stubGlobal("window", {});
    const { toast, toastQueue } = await import("./sileo");
    const real = backend();
    toastQueue.attach(real as never);

    const first = toast.error("That wasn't found.");
    const second = toast.error("That wasn't found.");

    expect(first).not.toBe(second);
    expect(real.error.mock.calls.map(([options]) => options.id)).toEqual([first, second]);
  });

  it("moves a long message into the description under a short status title while leaving short toasts unchanged", async () => {
    vi.stubGlobal("window", {});
    const { toast, toastQueue } = await import("./sileo");
    const real = backend();
    toastQueue.attach(real as never);
    const long = "That code didn't work. Check your authenticator and try again.";

    toast.error(long);
    toast.success("Saved");
    toast.warning(long);
    toast.info(long);
    toast.message(long);

    expect(real.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Error",
        description: long,
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
    expect(real.warning).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Warning",
        description: long,
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
    expect(real.info).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Info",
        description: long,
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
    expect(real.show).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Notice",
        description: long,
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
    expect(real.success).toHaveBeenCalledWith({ id: expect.any(String), title: "Saved" });
    expect(real.success.mock.calls[0]?.[0]).not.toHaveProperty("description");
    expect(real.success.mock.calls[0]?.[0]).not.toHaveProperty("autopilot");
  });

  it("supports an explicit short title plus wrapped description", async () => {
    vi.stubGlobal("window", {});
    const { toast, toastQueue } = await import("./sileo");
    const real = backend();
    toastQueue.attach(real as never);

    toast.error("Upload failed", { description: "File exceeds the 10 MB limit." });

    expect(real.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Upload failed",
        description: "File exceeds the 10 MB limit.",
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
  });

  it("decides by the measured width and viewport width, not the character count", async () => {
    const { titleOverflowsPill, pillTitleBudget } = await import("./sileo");
    // ~8px per glyph at a 16px root: 36 characters fit, 36 wide glyphs don't.
    const at16 = (perChar: number) => (m: string) => ({
      width: m.length * perChar,
      budget: pillTitleBudget(16),
    });
    expect(pillTitleBudget(16)).toBe(292);
    expect(pillTitleBudget(16, 1280)).toBe(292);
    expect(pillTitleBudget(16, 390)).toBe(292);
    expect(pillTitleBudget(16, 320)).toBe(238);
    expect(titleOverflowsPill("a".repeat(36), at16(6.5))).toBe(false);
    expect(titleOverflowsPill("W".repeat(30), at16(11))).toBe(true);
    // At a 320px phone width, the pill narrows from 350px to 296px:
    // a 36-character message that fit on desktop now overflows into description.
    const at320 = (m: string) => ({ width: m.length * 6.5, budget: pillTitleBudget(16, 320) });
    expect(titleOverflowsPill("a".repeat(36), at320)).toBe(true);
    // At a 24px root (large screens) the font grows but sileo's pill does not:
    // a 36-character message that fit at 16px no longer does.
    const at24 = (m: string) => ({ width: m.length * 6.5 * 1.5, budget: pillTitleBudget(24) });
    expect(titleOverflowsPill("We've emailed you a verification code", at24)).toBe(true);
    // Multi-line messages always promote to wrapped description.
    expect(titleOverflowsPill("Line 1\nLine 2", at16(1))).toBe(true);
  });

  it("falls back to a length rule when nothing can be measured", async () => {
    const { titleOverflowsPill } = await import("./sileo");
    expect(titleOverflowsPill("Saved", () => null)).toBe(false);
    expect(titleOverflowsPill("x".repeat(41), () => null)).toBe(true);
  });

  it("drops toasts on the server instead of queueing them in the process", async () => {
    const { toast, toastQueue } = await import("./sileo");
    toast.error("server-side");
    expect(toastQueue.pendingCount).toBe(0);
  });
});

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function findToastActionProps(node: unknown): Record<string, unknown> | null {
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.props.accessibleLabel === "string") {
    return el.props;
  }
  const children = el.props.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findToastActionProps(child);
      if (found) return found;
    }
  } else if (children) {
    return findToastActionProps(children);
  }
  return null;
}

describe("toast announcement lifecycle and accessibility", () => {
  it("routes polite vs assertive live regions, preserves bursts and repeated messages, and handles dismiss/clear", async () => {
    vi.stubGlobal("window", {});
    const { getAnnouncementsSnapshotFor, subscribeAnnouncements, toast } = await import("./sileo");
    const listener = vi.fn();
    const unsubscribe = subscribeAnnouncements(1, listener);

    const firstError = toast.error("First error");
    toast.error("Second error");
    const firstSaved = toast.success("Saved");
    const secondSaved = toast.success("Saved");
    toast.info("Heads up");
    toast.warning("Careful");
    toast.message("Notice text");

    const snap = getAnnouncementsSnapshotFor(1);
    expect(snap.assertive.map((e) => e.text)).toEqual(["First error", "Second error"]);
    expect(snap.polite.map((e) => e.text)).toEqual([
      "Saved",
      "Saved",
      "Heads up",
      "Careful",
      "Notice text",
    ]);
    // Repeated identical messages get distinct announcement IDs so keyed nodes remount/announce.
    expect(snap.polite[0]?.id).not.toBe(snap.polite[1]?.id);
    expect(firstSaved).not.toBe(secondSaved);

    toast.dismiss(firstError);
    expect(getAnnouncementsSnapshotFor(1).assertive.map((e) => e.text)).toEqual(["Second error"]);
    toast.dismiss(firstSaved);
    expect(getAnnouncementsSnapshotFor(1).polite.map((e) => e.text)).toEqual([
      "Saved",
      "Heads up",
      "Careful",
      "Notice text",
    ]);

    toast.clear();
    expect(getAnnouncementsSnapshotFor(1)).toEqual({ polite: [], assertive: [] });
    unsubscribe();
  });

  it("replays pre-mount announcements in a microtask without a visual backend and preserves FIFO order", async () => {
    vi.stubGlobal("window", {});
    const { getAnnouncementsSnapshotFor, subscribeAnnouncements, toast } = await import("./sileo");

    // Fired before any Toaster mounts.
    const dismissedBeforeMount = toast.warning("Cancelled early");
    toast.error("Early error");
    toast.dismiss(dismissedBeforeMount);

    const listener = vi.fn();
    const unsubscribe = subscribeAnnouncements(1, listener);
    // Not synchronously flushed yet so empty live regions mount first.
    expect(getAnnouncementsSnapshotFor(1)).toEqual({ polite: [], assertive: [] });

    // A toast fired right after subscribe before the microtask flushes must stay AFTER pre-mount toasts.
    toast.error("Immediate error");
    expect(getAnnouncementsSnapshotFor(1)).toEqual({ polite: [], assertive: [] });

    await flushMicrotasks();
    expect(getAnnouncementsSnapshotFor(1).assertive.map((e) => e.text)).toEqual([
      "Early error",
      "Immediate error",
    ]);
    expect(getAnnouncementsSnapshotFor(1).polite).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it("cancels queued pre-mount announcements on clear and survives StrictMode double-subscribe", async () => {
    vi.stubGlobal("window", {});
    const { getAnnouncementsSnapshotFor, subscribeAnnouncements, toast } = await import("./sileo");

    toast.info("Dropped");
    toast.clear();
    const unsub0 = subscribeAnnouncements(1, vi.fn());
    await flushMicrotasks();
    expect(getAnnouncementsSnapshotFor(1)).toEqual({ polite: [], assertive: [] });
    unsub0();

    // StrictMode mounts, cleans up before microtask runs, then remounts.
    toast.error("StrictMode alert");
    const firstUnsub = subscribeAnnouncements(2, vi.fn());
    firstUnsub();
    const secondListener = vi.fn();
    const secondUnsub = subscribeAnnouncements(3, secondListener);
    await flushMicrotasks();
    expect(getAnnouncementsSnapshotFor(3).assertive.map((e) => e.text)).toEqual([
      "StrictMode alert",
    ]);
    expect(secondListener).toHaveBeenCalledTimes(1);
    secondUnsub();
  });

  it("hands off between overlapping owners without re-announcing history on unmount or remount", async () => {
    vi.stubGlobal("window", {});
    const { getAnnouncementsSnapshotFor, subscribeAnnouncements, toast } = await import("./sileo");

    const l1 = vi.fn();
    const l2 = vi.fn();
    const unsub1 = subscribeAnnouncements(1, l1);
    const unsub2 = subscribeAnnouncements(2, l2);

    toast.error("Owner one alert");
    expect(getAnnouncementsSnapshotFor(1).assertive.map((e) => e.text)).toEqual([
      "Owner one alert",
    ]);
    // Secondary owner stays empty while owner 1 is active.
    expect(getAnnouncementsSnapshotFor(2)).toEqual({ polite: [], assertive: [] });

    // Unmounting owner 1 drops delivered history and promotes owner 2 for future toasts.
    unsub1();
    expect(getAnnouncementsSnapshotFor(2)).toEqual({ polite: [], assertive: [] });

    toast.success("Owner two notice");
    expect(getAnnouncementsSnapshotFor(2).polite.map((e) => e.text)).toEqual(["Owner two notice"]);
    expect(getAnnouncementsSnapshotFor(2).assertive).toEqual([]);

    // Unmounting last owner and remounting a fresh owner must not replay historical alerts.
    unsub2();
    const unsub3 = subscribeAnnouncements(3, vi.fn());
    await flushMicrotasks();
    expect(getAnnouncementsSnapshotFor(3)).toEqual({ polite: [], assertive: [] });
    unsub3();
  });

  it("applies localized Spanish titles and WCAG 2.5.3 Label in Name on promoted action toasts without nested controls", async () => {
    vi.stubGlobal("window", {});
    const { setToastLabels, toast, toastQueue } = await import("./sileo");
    const real = backend();
    toastQueue.attach(real as never);

    const longEn = "We couldn't reach the server right now. Check your connection and try again.";
    toast.error(longEn, { action: { label: "Try again", onClick: vi.fn() } });
    const enCall = real.error.mock.calls[0]?.[0] as { title: string; description: ReactElement };
    expect(enCall.title).toBe("Error");
    const enAction = findToastActionProps(enCall.description);
    expect(enAction?.accessibleLabel).toBe(`Error: ${longEn} — Try again`);
    const enHtml = renderToStaticMarkup(enCall.description);
    expect(enHtml).toContain("data-sileo-button");
    expect(enHtml).toContain("Try again");
    expect(enHtml).not.toMatch(/<(button|a)\b/i);

    setToastLabels({
      error: "Error",
      success: "Listo",
      warning: "Aviso",
      info: "Información",
      message: "Aviso",
    });
    const longEs = "Se guardaron los cambios en el repositorio principal sin errores pendientes.";
    toast.success(longEs, { action: { label: "Deshacer", onClick: vi.fn() } });
    const esCall = real.success.mock.calls[0]?.[0] as { title: string; description: ReactElement };
    expect(esCall.title).toBe("Listo");
    const esAction = findToastActionProps(esCall.description);
    expect(esAction?.accessibleLabel).toBe(`Listo: ${longEs} — Deshacer`);
    const esHtml = renderToStaticMarkup(esCall.description);
    expect(esHtml).toContain("Deshacer");
    expect(esHtml).not.toMatch(/<(button|a)\b/i);
  });
});
