import type { MiddlewareHandler } from "hono";

/**
 * Path segments that follow these prefixes are credentials (Better-Auth's
 * emailed password-reset link is `/api/auth/reset-password/<token>`).
 */
const SECRET_PATH_PREFIXES = ["/api/auth/reset-password/"];

/**
 * Health/readiness probes and built client static assets whose successful
 * GET/HEAD responses are omitted from the production access log so startup
 * notices (such as the one-time `[bootstrap]` token) stay visible in short log
 * views. Errors (status >= 400) and non-GET/HEAD requests are always logged.
 */
const QUIET_PROBE_PATHS = new Set(["/health", "/ready"]);
const QUIET_STATIC_ROOT_PATHS = new Set([
  "/favicon.ico",
  "/manifest.webmanifest",
  "/offline.html",
  "/registerSW.js",
  "/sw.js",
]);
const QUIET_STATIC_ROOT_PATTERNS = [
  /^\/(?:apple-touch-icon|maskable-icon|pwa)-[a-z0-9-]+\.png$/,
  /^\/workbox-[a-z0-9_-]+\.js$/,
];

function isQuietAccessLogPath(pathname: string): boolean {
  if (QUIET_PROBE_PATHS.has(pathname)) return true;
  if (pathname.startsWith("/assets/")) return true;
  if (QUIET_STATIC_ROOT_PATHS.has(pathname)) return true;
  return QUIET_STATIC_ROOT_PATTERNS.some((pattern) => pattern.test(pathname));
}

interface RequestLogOptions {
  /**
   * When true (production), omit access-log lines for successful (status < 400)
   * GET/HEAD health/readiness probes and static asset requests. Errors and all
   * other requests are still logged.
   */
  quietProbesAndAssets?: boolean;
}

/**
 * The part of a request URL that is safe to write to the server log: the path
 * only, never the query string (verification links, OAuth codes and signed
 * OAuth queries travel there), with credential path segments replaced.
 * The privacy notice (`/$lang/privacy`) states what the log holds; keep the
 * two in step.
 */
export function loggablePath(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    const pathStart = url.indexOf("/", url.indexOf("//") + 2);
    pathname = (pathStart === -1 ? "/" : url.slice(pathStart)).split(/[?#]/)[0] ?? "/";
  }
  for (const prefix of SECRET_PATH_PREFIXES) {
    if (pathname.startsWith(prefix) && pathname.length > prefix.length) {
      return `${prefix}[redacted]`;
    }
  }
  return pathname;
}

function elapsed(start: number): string {
  const ms = Date.now() - start;
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`;
}

/**
 * Access log in Hono's `logger()` format (`<-- GET /path`, then
 * `--> GET /path 200 12ms`) through `print`, minus the query string and any
 * credential path segment. No client IP, headers or bodies are logged.
 */
export function requestLog(
  print: (message: string) => void,
  options?: RequestLogOptions,
): MiddlewareHandler {
  const quietProbesAndAssets = options?.quietProbesAndAssets === true;
  return async (c, next) => {
    const { method } = c.req;
    const path = loggablePath(c.req.url);
    const quiet =
      quietProbesAndAssets && (method === "GET" || method === "HEAD") && isQuietAccessLogPath(path);
    if (quiet) {
      const start = Date.now();
      try {
        await next();
      } catch (err) {
        print(`--> ${method} ${path} 500 ${elapsed(start)}`);
        throw err;
      }
      if (c.res.status >= 400) {
        print(`--> ${method} ${path} ${c.res.status} ${elapsed(start)}`);
      }
      return;
    }
    print(`<-- ${method} ${path}`);
    const start = Date.now();
    await next();
    print(`--> ${method} ${path} ${c.res.status} ${elapsed(start)}`);
  };
}
