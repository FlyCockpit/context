import enCommon from "@cockpit-context/locales/src/en-US/common.json";
import esCommon from "@cockpit-context/locales/src/es-MX/common.json";
import { Toaster } from "@cockpit-context/ui/components/sileo";
import { DEFAULT_TOAST_LABELS, useUiLabels } from "@cockpit-context/ui/components/ui-labels";
import { createInstance } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { describe, expect, it } from "vitest";

import { UiLabelsBridge } from "./ui-labels-bridge";

function LabelsProbe({ sink }: { sink: { labels?: ReturnType<typeof useUiLabels> } }) {
  sink.labels = useUiLabels();
  return null;
}

describe("UiLabelsBridge", () => {
  it.each([
    ["en-US", enCommon.actions.close, enCommon.toast],
    ["es-MX", esCommon.actions.close, esCommon.toast],
  ] as const)(
    "supplies localized close and toast status titles for %s",
    async (language, expectedClose, expectedToast) => {
      const i18n = createInstance();
      await i18n.init({
        lng: language,
        resources: { "en-US": { common: enCommon }, "es-MX": { common: esCommon } },
        defaultNS: "common",
        interpolation: { escapeValue: false },
        react: { useSuspense: false },
      });
      const sink: { labels?: ReturnType<typeof useUiLabels> } = {};
      renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <UiLabelsBridge>
            <LabelsProbe sink={sink} />
          </UiLabelsBridge>
        </I18nextProvider>,
      );
      expect(sink.labels).toEqual({ close: expectedClose, toast: expectedToast });
    },
  );

  it("keeps English defaults without a translation provider", () => {
    const sink: { labels?: ReturnType<typeof useUiLabels> } = {};
    renderToStaticMarkup(<LabelsProbe sink={sink} />);
    expect(sink.labels).toEqual({ close: "Close", toast: DEFAULT_TOAST_LABELS });
  });

  it("renders always-mounted polite and assertive sr-only live regions inside Toaster", () => {
    const html = renderToStaticMarkup(<Toaster />);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('data-toast-live="polite"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('aria-live="assertive"');
    expect(html).toContain('data-toast-live="assertive"');
    expect(html).toContain('aria-relevant="additions"');
  });
});
