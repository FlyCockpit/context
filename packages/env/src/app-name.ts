export const DEFAULT_APP_NAME = "Cockpit Context";
export const APP_NAME_MAX_LENGTH = 80;

/**
 * Trim outer whitespace and treat blank strings as unset so every consumer
 * (web bundle, server runtime, /llms.txt, 2FA TOTP issuer, Vite config)
 * normalizes `VITE_APP_NAME` identically.
 */
export function normalizeAppNameInput(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}
