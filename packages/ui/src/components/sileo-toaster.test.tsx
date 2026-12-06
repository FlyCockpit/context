import { describe, expect, it, vi } from "vitest";

vi.mock("sileo", () => ({
  Toaster: () => null,
  sileo: {},
}));
vi.mock("sileo/styles.css", () => ({}));

import { sanitizeSileoContainer } from "./sileo-toaster";

function createFakeElement(initial: Record<string, string> = {}) {
  const attrs = new Map(Object.entries(initial));
  const setAttribute = vi.fn((name: string, value: string) => {
    attrs.set(name, value);
  });
  return {
    attrs,
    setAttribute,
    getAttribute: (name: string) => attrs.get(name) ?? null,
  };
}

describe("sanitizeSileoContainer", () => {
  it("silences sileo viewports and hides decorative canvas and badge elements", () => {
    const viewport = createFakeElement({ "aria-live": "polite" });
    const canvas = createFakeElement();
    const badge = createFakeElement({ "aria-hidden": "false" });

    const container = {
      querySelectorAll(selector: string) {
        if (selector === "[data-sileo-viewport]") return [viewport];
        if (selector === "[data-sileo-canvas], [data-sileo-badge]") return [canvas, badge];
        return [];
      },
    };

    sanitizeSileoContainer(container);

    expect(viewport.getAttribute("aria-live")).toBe("off");
    expect(canvas.getAttribute("aria-hidden")).toBe("true");
    expect(badge.getAttribute("aria-hidden")).toBe("true");
    expect(viewport.setAttribute).toHaveBeenCalledTimes(1);
    expect(canvas.setAttribute).toHaveBeenCalledTimes(1);
    expect(badge.setAttribute).toHaveBeenCalledTimes(1);

    // Subsequent passes (e.g. MutationObserver ticks) are no-ops once attributes match.
    sanitizeSileoContainer(container);
    expect(viewport.setAttribute).toHaveBeenCalledTimes(1);
    expect(canvas.setAttribute).toHaveBeenCalledTimes(1);
    expect(badge.setAttribute).toHaveBeenCalledTimes(1);

    // If sileo mutates aria-live back to polite, re-running restores aria-live="off".
    viewport.attrs.set("aria-live", "polite");
    sanitizeSileoContainer(container);
    expect(viewport.getAttribute("aria-live")).toBe("off");
    expect(viewport.setAttribute).toHaveBeenCalledTimes(2);
  });
});
