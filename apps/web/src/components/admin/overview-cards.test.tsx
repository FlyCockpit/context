import enAdmin from "@cockpit-context/locales/src/en-US/admin.json";
import enCommon from "@cockpit-context/locales/src/en-US/common.json";
import { createInstance } from "i18next";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: state.data, isPending: !state.data }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/utils/orpc", () => ({
  orpc: { adminOverview: { stats: { queryOptions: () => ({}) } } },
}));

const { AdminOverviewCards } = await import("./overview-cards");
const i18n = createInstance();
beforeAll(async () => {
  await i18n.init({
    lng: "en-US",
    resources: { "en-US": { admin: enAdmin, common: enCommon } },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
});
const render = () =>
  renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <AdminOverviewCards lang="en-US" />
    </I18nextProvider>,
  );
const stats = (sshKeys: number, knownHosts: number) => ({
  users: { active: 0, archived: 0 },
  storage: { totalBytes: 0, capBytes: 0 },
  jobs: { failed: 0 },
  settings: { signupOpen: false },
  weakRsaKeys: { sshKeys, knownHosts },
});
describe("admin weak RSA notice", () => {
  it("shows pluralized counts when weak keys exist", () => {
    state.data = stats(1, 2);
    expect(render()).toContain("1 SSH key and 2 confirmed host keys");
    expect(render()).toContain('role="status"');
  });
  it("stays hidden while loading or when both counts are zero", () => {
    state.data = undefined;
    expect(render()).not.toContain('role="status"');
    state.data = stats(0, 0);
    expect(render()).not.toContain('role="status"');
  });
});
