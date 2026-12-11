import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TwoFactorSetupDetails } from "@/components/two-factor-setup-details";
import { claudeTokenCommand, codexTokenCommand, mcpJsonConfig } from "@/lib/access";
import { SecretReveal } from "./secret-reveal";

const { actions, renderQr, toastError, writeText } = vi.hoisted(() => ({
  actions: new Map<string, () => void | Promise<void>>(),
  renderQr: vi.fn(() => <svg aria-label="Authenticator QR" />),
  toastError: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, useState: vi.fn(react.useState) };
});

vi.mock("@cockpit-context/ui/components/button", () => ({
  Button: ({
    "aria-label": label,
    onClick,
  }: {
    "aria-label": string;
    onClick: () => void | Promise<void>;
  }) => {
    actions.set(label, onClick);
    return <button type="button" aria-label={label} />;
  },
}));
vi.mock("@cockpit-context/ui/components/sileo", () => ({
  toast: { success: vi.fn(), error: toastError },
}));
vi.mock("@/components/lazy-qr-code", () => ({ LazyQRCode: renderQr }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { label: string }) => (options ? `${key} ${options.label}` : key),
  }),
}));

const mask = "••••••••";

beforeEach(() => {
  vi.useFakeTimers();
  toastError.mockClear();
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function renderField(props: Omit<Parameters<typeof SecretReveal>[0], "label">) {
  let visible = false;
  return () => {
    actions.clear();
    vi.mocked(useState).mockReturnValueOnce([
      visible,
      (next: unknown) => {
        visible = next === true;
      },
    ]);
    return renderToStaticMarkup(<SecretReveal {...props} label="fixture" />);
  };
}

describe("SecretReveal", () => {
  it("uses its real initial state to mask a new one-time result", () => {
    const html = renderToStaticMarkup(
      <SecretReveal value="example-secret" label="token" onDone={vi.fn()} />,
    );
    expect(html).toContain(mask);
    expect(html).not.toContain("example-secret");
    expect(html).toContain("dashboard:access.secret.description");
    expect(html).toContain('aria-label="common:actions.showSecret token"');
  });

  it.each([
    ["standalone", "example-secret", false, mask],
    ["fallback link", "https://example.com/reset-password?token=fixture", false, mask],
    ["backup codes", "fixture-code-1\nfixture-code-2", true, `${mask}\n${mask}`],
  ])(
    "masks %s by default, copies the original, and toggles visibility",
    async (_name, value, multiline, masked) => {
      const render = renderField({ value, multiline });
      expect(render()).toContain(masked);
      expect(render()).not.toContain(value.split("\n")[0]);
      const copy = actions.get("common:actions.copySecret fixture");
      expect(copy).toBeDefined();
      await copy?.();
      expect(writeText).toHaveBeenCalledExactlyOnceWith(value);
      expect(render()).toContain(masked);

      actions.get("common:actions.showSecret fixture")?.();
      expect(render()).toContain(value);
      actions.get("common:actions.hideSecret fixture")?.();
      expect(render()).toContain(masked);
      expect(render()).not.toContain(value.split("\n")[0]);
    },
  );

  it.each([
    ["Claude", claudeTokenCommand, false, `Authorization: Bearer ${mask}`],
    ["Codex", codexTokenCommand, true, `export COCKPIT_CONTEXT_TOKEN=${mask}`],
    ["JSON", mcpJsonConfig, true, `Bearer ${mask}`],
  ])(
    "masks only the embedded token in %s and copies the complete snippet",
    async (_name, format, multiline, marker) => {
      const url = "https://example.com/mcp";
      const token = "cockpit_context_fixture-ABC_123";
      const value = format(url, token);
      const html = renderField({ value, secretPart: token, multiline })();
      expect(html).toContain(marker);
      expect(html).toContain(url);
      expect(html).not.toContain(token);

      await actions.get("common:actions.copySecret fixture")?.();
      expect(writeText).toHaveBeenCalledExactlyOnceWith(value);
    },
  );

  it.each([false, true])("guides manual copying after failure with visible=%s", async (visible) => {
    const value = "example-secret";
    const render = renderField({ value });
    writeText.mockRejectedValueOnce(new Error("Clipboard access denied"));
    const execCommand = vi.fn(() => false);
    vi.stubGlobal("document", {
      createElement: () => ({ style: {}, setAttribute: vi.fn(), select: vi.fn(), remove: vi.fn() }),
      body: { appendChild: vi.fn() },
      execCommand,
    });
    render();
    if (visible) actions.get("common:actions.showSecret fixture")?.();
    render();
    await actions.get("common:actions.copySecret fixture")?.();
    expect(execCommand).toHaveBeenCalledExactlyOnceWith("copy");
    expect(toastError).toHaveBeenCalledExactlyOnceWith("errors:couldNotCopySecret");
    const html = render();
    expect(html).toContain(visible ? value : mask);
    expect(html).not.toContain(visible ? mask : value);
  });
});

it("renders the TOTP QR while masking the manual seed and each backup code", () => {
  const uri = "otpauth://totp/test?secret=FIXTURESEED";
  const html = renderToStaticMarkup(
    <TwoFactorSetupDetails
      totpURI={uri}
      manualPrompt="Enter a key manually"
      qrPrompt="Scan the QR"
      backupCodesLabel="Backup codes"
      backupCodes={["fixture-code-1", "fixture-code-2"]}
    />,
  );
  expect(renderQr.mock.calls).toEqual([[expect.objectContaining({ value: uri }), undefined]]);
  expect(html).toContain('aria-label="Authenticator QR"');
  expect(html).toContain(`>${mask}</code>`);
  expect(html).toContain(`${mask}\n${mask}`);
  expect(html).toContain(
    'aria-label="common:actions.showSecret auth:twoFactor.setupKeyActionLabel"',
  );
  expect(html).toContain(
    'aria-label="common:actions.showSecret auth:twoFactor.backupCodesActionLabel"',
  );
  expect(html).not.toMatch(/FIXTURESEED|fixture-code-/);
});
