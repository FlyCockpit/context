/**
 * Pure helpers for locating and loading the repository-root `.env`.
 *
 * Nothing in this module runs at import time. Importing it has no effect on
 * `process.env` — that is the whole point of keeping it separate from
 * `./load-dotenv`, which is the side-effect entry:
 *
 * - `./load-dotenv` — `import "@cockpit-context/env/load-dotenv";` as the FIRST import
 *   of a process entrypoint. Side effect only, exports nothing.
 * - `./root-env` (this file) — for callers that need to know WHICH keys the
 *   file supplied (see `LoadRootDotenvResult.parsed`). The one such caller today
 *   is `apps/web/vite.config.ts`.
 *
 *   `packages/db/prisma.config.ts` is NOT an example of this, despite looking
 *   like one: it imports `dotenv` directly and must keep doing so. It is loaded
 *   by `prisma generate` during `pnpm install`, before any workspace source
 *   exists in the Docker build context, so routing it through this module breaks
 *   both image builds — a failure `pnpm build`, `pnpm test`, and typecheck all
 *   miss. `scripts/check-load-dotenv-contract.ts` allowlists it deliberately.
 *
 * Either way the rule from `./load-dotenv` still holds: only process
 * entrypoints load. The validation modules (`./shared`, `./server`, `./web`,
 * `./native`) must never import this file — they run inside the production
 * server bundle and the web SSR graph, which must stay free of `dotenv`.
 * `pnpm env:check-entrypoints` enforces both halves of that contract.
 */
import fs from "node:fs";
import path from "node:path";
import { config as loadEnv, parse as parseEnv } from "dotenv";

/**
 * Files that only exist at the monorepo root. Checked as a set rather than a
 * fixed `../../..` hop from `import.meta.dirname` because that relative depth
 * is only correct for unbundled source under `packages/env/src` — it is wrong
 * for tsdown output, for a Vite SSR chunk, and for anything else that moves the
 * module relative to the root.
 */
const ROOT_MARKERS = ["pnpm-workspace.yaml", "turbo.json"] as const;

export interface LoadRootDotenvResult {
  /** Absolute path to the monorepo root, or `null` if it could not be found. */
  root: string | null;
  /** Absolute path to the root `.env`, or `null` when the root is unknown. */
  envPath: string | null;
  /** True when a `.env` file was found AND parsed. */
  loaded: boolean;
  /**
   * Keys the root `.env` file itself declared, whether or not they won.
   *
   * dotenv never overrides an existing `process.env` value, so this is NOT the
   * same as "keys this call set". It answers a different question: "did this
   * value come from the developer's root `.env`?" — which is what a consumer
   * needs when a root-only variable would otherwise be mistaken for one the
   * platform injected. See `apps/web/vite.config.ts` for the worked case.
   */
  parsed: Record<string, string>;
}

/** Walk up from `startDir` until a directory contains a root marker. */
export function findRepoRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    if (ROOT_MARKERS.some((marker) => fs.existsSync(path.join(dir, marker)))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Locate the monorepo root from this module's location, falling back to the
 * process CWD (covers bundled output that no longer sits inside the repo tree).
 */
export function resolveRepoRoot(): string | null {
  return findRepoRoot(import.meta.dirname) ?? findRepoRoot(process.cwd());
}

/** Absolute path to the root `.env`, or `null` if the root cannot be located. */
export function resolveRootEnvPath(): string | null {
  const root = resolveRepoRoot();
  return root ? path.join(root, ".env") : null;
}

// Warn-once guard. A process may reach this more than once (a side-effect
// import plus a direct call), and repeating the same advice makes it read like
// two distinct problems.
let warnedNoRoot = false;

export interface LoadRootDotenvOptions {
  /**
   * When true (default), fall back to reading only `VITE_APP_NAME` from
   * `apps/web/.env*` (in Vite's file precedence order) if `VITE_APP_NAME` is
   * unset after loading the repository-root `.env`. Vite's own config passes
   * `false` so Vite retains native `.env*` precedence for all `VITE_*` keys.
   */
  includeWebAppName?: boolean;
  /** Optional explicit repo root (for deterministic unit tests). */
  root?: string;
}

function findClosingBrace(input: string, openIndex: number): number {
  let depth = 1;
  for (let i = openIndex + 1; i < input.length; i += 1) {
    if (input[i] === "\\" && i + 1 < input.length) {
      i += 1;
      continue;
    }
    if (input[i] === "$" && input[i + 1] === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (input[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Expand Vite/dotenv-expand v13 variable references (`$VAR`, `${VAR}`,
 * `${VAR:-alt}`, `${VAR-alt}`, `${VAR:+alt}`, `${VAR+alt}`, nested braces,
 * and `\$` escapes) against an already-expanded environment map.
 */
function expandEnvValue(raw: string, expandedEnv: Record<string, string | undefined>): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && raw[i + 1] === "$") {
      out += "$";
      i += 1;
      continue;
    }
    if (ch !== "$") {
      out += ch;
      continue;
    }
    if (raw[i + 1] === "{") {
      const close = findClosingBrace(raw, i + 1);
      if (close === -1) {
        out += ch;
        continue;
      }
      const inner = raw.slice(i + 2, close);
      const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?-|:?\+)([\s\S]*))?$/.exec(inner);
      if (!match) {
        out += raw.slice(i, close + 1);
        i = close;
        continue;
      }
      const [, name, op, operand = ""] = match;
      const val = expandedEnv[name!];
      if (!op) {
        out += val ?? "";
      } else if (op === ":-" || op === "-") {
        out += val !== undefined && val !== "" ? val : expandEnvValue(operand, expandedEnv);
      } else if (op === ":+" || op === "+") {
        out += val !== undefined && val !== "" ? expandEnvValue(operand, expandedEnv) : "";
      }
      i = close;
      continue;
    }
    const bare = /^[A-Za-z_][A-Za-z0-9_]*/.exec(raw.slice(i + 1));
    if (bare) {
      out += expandedEnv[bare[0]] ?? "";
      i += bare[0].length;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Read only `VITE_APP_NAME` from `apps/web/.env*` in Vite's exact file
 * precedence order (`.env` < `.env.local` < `.env.<mode>` < `.env.<mode>.local`),
 * merging keys across files and expanding progressively in declaration order
 * against a private copy of `process.env` (matching Vite's `dotenv-expand` v13)
 * so only the resolved `VITE_APP_NAME` is published.
 */
function readWebAppNameFallback(root: string, mode: string): string | undefined {
  const webDir = path.join(root, "apps", "web");
  const candidates = [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`];
  const merged: Record<string, string> = {};
  for (const filename of candidates) {
    const filePath = path.join(webDir, filename);
    if (!fs.existsSync(filePath)) continue;
    Object.assign(merged, parseEnv(fs.readFileSync(filePath, "utf-8")));
  }
  if (!Object.hasOwn(merged, "VITE_APP_NAME")) {
    return undefined;
  }
  const expandedEnv: Record<string, string | undefined> = { ...process.env };
  for (const [key, value] of Object.entries(merged)) {
    if (Object.hasOwn(process.env, key)) continue;
    expandedEnv[key] = expandEnvValue(value, expandedEnv);
  }
  const resolved = expandedEnv.VITE_APP_NAME;
  return resolved && resolved.trim().length > 0 ? resolved : undefined;
}

/**
 * Load the repository-root `.env` into `process.env`.
 *
 * Idempotent and safe to call more than once: dotenv never overrides a key that
 * is already present, so values from the real environment always win over the
 * file, and a second call changes nothing.
 *
 * A missing `.env` is a no-op, not an error — production containers inject env
 * vars and ship no `.env` file.
 */
export function loadRootDotenv(options: LoadRootDotenvOptions = {}): LoadRootDotenvResult {
  const root = options.root ?? resolveRepoRoot();

  if (!root) {
    // Production injects env and may not have monorepo markers next to a
    // fully-bundled binary; stay silent there. Locally, a missing root usually
    // means a wrong CWD — surface that before Zod "required env" noise.
    if (!warnedNoRoot && process.env.NODE_ENV !== "production") {
      warnedNoRoot = true;
      console.warn(
        "[env] Could not find the monorepo root (no pnpm-workspace.yaml / turbo.json " +
          "above this module or process.cwd()). Root .env was not loaded — set env " +
          "vars in the process environment, or run from the repository tree.",
      );
    }
    return { root: null, envPath: null, loaded: false, parsed: {} };
  }

  const envPath = path.join(root, ".env");
  const result = loadEnv({ path: envPath });

  if (options.includeWebAppName !== false && process.env.VITE_APP_NAME === undefined) {
    const mode = process.env.NODE_ENV || "development";
    const webAppName = readWebAppNameFallback(root, mode);
    if (webAppName !== undefined) {
      process.env.VITE_APP_NAME = webAppName;
    }
  }

  return {
    root,
    envPath,
    loaded: result.parsed !== undefined,
    parsed: result.parsed ?? {},
  };
}
