import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Route files export only `Route` (AGENTS.md), so the page's component is
 * reached by mocking `createFileRoute` to hand back the options it was given,
 * and `lazyRouteComponent`, which the router plugin's code splitter wraps every
 * route `component` in at module scope.
 */
const harness = vi.hoisted(() => ({
  // Disable2FASection's useState slots, in declaration order: showConfirm,
  // password, isLoading, passwordError. The react mock below stores them here
  // so a re-render (calling the component again) sees updated values.
  state: [] as unknown[],
  cursor: 0,
  twoFactorEnabled: true,
  disable: vi.fn(),
  reload: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  // Captured by the lazyRouteComponent mock: how to load the split chunk that
  // really holds the page's component.
  pageImporter: undefined as undefined | (() => Promise<Record<string, unknown>>),
  pageExportName: "default",
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (harness.state[index] === undefined) harness.state[index] = initial;
    return [
      harness.state[index],
      (value: unknown) => {
        harness.state[index] = value;
      },
    ];
  },
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useRouteContext: () => ({
      session: { user: { twoFactorEnabled: harness.twoFactorEnabled } },
    }),
  }),
  // The router plugin's code splitter wraps the `component` option in this at
  // module scope. Record how to load the split chunk; beforeAll resolves it.
  lazyRouteComponent: (importer: () => Promise<Record<string, unknown>>, name = "default") => {
    harness.pageImporter = importer;
    harness.pageExportName = name;
    return () => {
      throw new Error("resolve the captured importer before rendering");
    };
  },
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { canChangePassword: false }, isPending: false, isError: false }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@cockpit-context/ui/components/sileo", () => ({
  toast: { error: harness.error, success: harness.success },
}));
vi.mock("@/utils/friendly-error", () => ({
  friendly: (_error: unknown, fallback?: string) => fallback ?? "friendly copy",
  isRateLimit: (e: { status?: number }) => e.status === 429,
}));
vi.mock("@/utils/orpc", () => ({
  orpc: { auth: { passwordCapabilities: { queryOptions: () => ({}) } } },
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { twoFactor: { disable: harness.disable } } }));
vi.mock("@/components/two-factor-enrollment", () => ({ TwoFactorEnrollment: () => null }));

// Importing the route module is what runs its (mocked) `createFileRoute` and
// captures the split-chunk importer; the route object itself is unused here.
import "./security";

/** The real page component, resolved from the plugin's split chunk. */
let Page: () => unknown;
beforeAll(async () => {
  const mod = (await harness.pageImporter?.()) ?? {};
  Page = mod[harness.pageExportName] as () => unknown;
});

type Node = {
  type?: unknown;
  props?: {
    children?: unknown;
    onClick?: () => unknown;
    onChange?: (event: { target: { value: string } }) => void;
    id?: string;
    role?: string;
    "aria-invalid"?: boolean;
    "aria-describedby"?: string;
  };
};

/**
 * Every host element, component element and string in the rendered tree.
 * JSX builds the whole tree eagerly, so traversal itself never runs a
 * component's hooks: function-typed children are collected as elements, and
 * tests call Disable2FASection explicitly through renderSection().
 */
function walk(node: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  if (typeof node !== "object" || node === null) return out;
  out.push(node as Node);
  const children = (node as Node).props?.children;
  if (typeof children === "function") return out;
  if (children !== undefined) walk(children, out);
  return out;
}

/** Render the settings page with the state slots kept across renders. */
function renderPage() {
  harness.cursor = 0;
  return walk(Page());
}

/**
 * Render Disable2FASection directly. SecuritySettings itself calls no useState,
 * so the section's own slots are state[0..3] (showConfirm, password,
 * isLoading, passwordError).
 */
function renderSection() {
  const page = renderPage();
  const section = page.find(
    (n) => (n.type as { name?: string } | undefined)?.name === "Disable2FASection",
  );
  if (!section) throw new Error("Disable2FASection not found in the rendered page");
  return walk((section.type as () => unknown)());
}

const disableButton = (nodes: Node[]) =>
  nodes.find((n) => n.props?.children === "settings:security.disable");
const passwordInput = (nodes: Node[]) => nodes.find((n) => n.props?.id === "disable-password");

/** The confirm step, with a password typed, ready to submit. */
function openConfirm(typed = "pw") {
  const page = renderPage();
  const sectionEl = page.find(
    (n) => (n.type as { name?: string } | undefined)?.name === "Disable2FASection",
  );
  if (!sectionEl) throw new Error("Disable2FASection not found in the rendered page");
  const section = walk((sectionEl.type as () => unknown)());
  const toggle = section.find((n) => n.props?.children === "settings:security.disable2FA");
  toggle?.props?.onClick?.();
  const next = renderSection();
  harness.state[1] = typed;
  return next;
}

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  harness.state = [];
  harness.twoFactorEnabled = true;
  vi.stubGlobal("window", { location: { reload: harness.reload } });
});
afterEach(() => {
  consoleError.mockRestore();
  vi.unstubAllGlobals();
});

describe("Disable2FASection", () => {
  it("says a wrong password under the password box instead of a toast", async () => {
    openConfirm();
    harness.disable.mockResolvedValueOnce({ error: { code: "INVALID_PASSWORD" } });
    const button = disableButton(renderSection());
    await button?.props?.onClick?.();

    expect(harness.state[3]).toBe("settings:security.currentPasswordMismatch");
    const nodes = renderSection();
    const input = passwordInput(nodes);
    expect(input?.props?.["aria-invalid"]).toBe(true);
    expect(input?.props?.["aria-describedby"]).toBe("disable-password-error");
    const alert = nodes.find((n) => n.props?.id === "disable-password-error");
    expect(alert?.props?.role).toBe("alert");
    expect(harness.error).not.toHaveBeenCalled();
    expect(harness.reload).not.toHaveBeenCalled();
    // The refusal is still logged for debugging.
    expect(consoleError).toHaveBeenCalledOnce();
  });

  it("clears the inline error as soon as the password changes", async () => {
    openConfirm();
    harness.disable.mockResolvedValueOnce({ error: { code: "INVALID_PASSWORD" } });
    await disableButton(renderSection())?.props?.onClick?.();
    expect(harness.state[3]).not.toBeNull();

    const input = passwordInput(renderSection());
    input?.props?.onChange?.({ target: { value: "typed" } });
    expect(harness.state[1]).toBe("typed");
    expect(harness.state[3]).toBeNull();
  });

  it("shows a rate limit as a toast, not as a field error", async () => {
    openConfirm();
    harness.disable.mockResolvedValueOnce({ error: { status: 429, code: "TOO_MANY_REQUESTS" } });
    await disableButton(renderSection())?.props?.onClick?.();

    expect(harness.error).toHaveBeenCalledExactlyOnceWith("settings:security.couldNotDisable");
    expect(harness.state[3]).toBeNull();
    expect(harness.reload).not.toHaveBeenCalled();
  });

  it("shows any other refusal as a toast", async () => {
    openConfirm();
    harness.disable.mockResolvedValueOnce({ error: { status: 500, code: "INTERNAL" } });
    await disableButton(renderSection())?.props?.onClick?.();

    expect(harness.error).toHaveBeenCalledExactlyOnceWith("settings:security.couldNotDisable");
    expect(harness.state[3]).toBeNull();
  });

  it("shows a thrown failure as a toast", async () => {
    openConfirm();
    harness.disable.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await disableButton(renderSection())?.props?.onClick?.();

    expect(harness.error).toHaveBeenCalledExactlyOnceWith("settings:security.couldNotDisable");
    expect(harness.state[3]).toBeNull();
  });

  it("keeps the success path: success toast, reload, no error", async () => {
    openConfirm();
    harness.disable.mockResolvedValueOnce({ data: { status: true } });
    await disableButton(renderSection())?.props?.onClick?.();

    expect(harness.disable).toHaveBeenCalledWith({ password: "pw" });
    expect(harness.success).toHaveBeenCalledExactlyOnceWith("settings:security.disabledSuccess");
    expect(harness.reload).toHaveBeenCalledOnce();
    expect(harness.error).not.toHaveBeenCalled();
    expect(harness.state[3]).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("cancel and reopen start from a clean password box", async () => {
    openConfirm();
    harness.disable.mockResolvedValueOnce({ error: { code: "INVALID_PASSWORD" } });
    await disableButton(renderSection())?.props?.onClick?.();
    expect(harness.state[3]).not.toBeNull();

    const cancel = renderSection().find((n) => n.props?.children === "common:actions.cancel");
    cancel?.props?.onClick?.();
    expect(harness.state[0]).toBe(false);
    expect(harness.state[3]).toBeNull();

    // Reopening shows the password box again, without the stale refusal.
    const reopened = openConfirm();
    const input = passwordInput(reopened);
    expect(input?.props?.["aria-invalid"]).toBeUndefined();
    expect(reopened.find((n) => n.props?.id === "disable-password-error")).toBeUndefined();
  });
});
