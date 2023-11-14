import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ runTimeoutSeconds: 600 as number | null }));

vi.mock("@cockpit-context/env/server", () => ({
  env: {
    OPENROUTER_API_KEY: "or-key",
    COCKPIT_CONTEXT_MODEL: "vendor/main",
    COCKPIT_CONTEXT_MODEL_API: "messages",
    COCKPIT_CONTEXT_OPENROUTER_BASE_URL: "http://localhost:4010/api/v1",
    COCKPIT_CONTEXT_MAX_HELPERS: 12,
    COCKPIT_CONTEXT_MAX_ITERATIONS: null,
    COCKPIT_CONTEXT_MAX_RUN_COST_USD: 0,
    // Read live, so a case can flip the timeout without resetting the module registry.
    get COCKPIT_CONTEXT_RUN_TIMEOUT_SECONDS() {
      return state.runTimeoutSeconds;
    },
    COCKPIT_CONTEXT_MODEL_STALL_SECONDS: 90,
    COCKPIT_CONTEXT_MAX_CONCURRENT_RUNS: 4,
    COCKPIT_CONTEXT_MAX_CONCURRENT_RUNS_PER_USER: 3,
    COCKPIT_CONTEXT_MAX_QUEUED_RUNS_PER_USER: 20,
    JOBS_CONCURRENCY: 2,
    COCKPIT_CONTEXT_LSP_MAX_SERVERS: 4,
    COCKPIT_CONTEXT_LSP_IDLE_SECONDS: 30,
    COCKPIT_CONTEXT_LSP_SANDBOX: "required",
    COCKPIT_CONTEXT_EPHEMERAL_QUERIES_ENABLED: true,
    COCKPIT_CONTEXT_EPHEMERAL_MODEL: "vendor/small",
    COCKPIT_CONTEXT_EPHEMERAL_MAX_ITERATIONS: 15,
    COCKPIT_CONTEXT_EPHEMERAL_TIMEOUT_SECONDS: 120,
    COCKPIT_CONTEXT_EPHEMERAL_CACHE_TTL_SECONDS: 900,
  },
  COCKPIT_CONTEXT_HELPER_MODEL: "vendor/main",
  COCKPIT_CONTEXT_MAX_PARALLEL_HELPERS: 4,
}));

const { loadRunConfig } = await import("./config");

describe("loadRunConfig", () => {
  it("maps the COCKPIT_CONTEXT_* and OpenRouter variables onto the engine config", () => {
    expect(loadRunConfig()).toEqual({
      apiKey: "or-key",
      model: "vendor/main",
      helperModel: "vendor/main",
      modelApi: "messages",
      baseUrl: "http://localhost:4010/api/v1",
      maxParallelHelpers: 4,
      maxHelpers: 12,
      maxIterations: null,
      maxRunCostUsd: 0,
      runTimeoutMs: 600_000,
      modelStallTimeoutMs: 90_000,
      maxConcurrentRuns: 4,
      maxConcurrentRunsPerUser: 3,
      maxQueuedRunsPerUser: 20,
      maxConcurrentSummaries: 2,
      lspMaxServers: 4,
      lspIdleMs: 30_000,
      lspSandbox: "required",
      ephemeralEnabled: true,
      ephemeralModel: "vendor/small",
      ephemeralMaxIterations: 15,
      ephemeralTimeoutMs: 120_000,
      ephemeralCacheTtlMs: 900_000,
    });
  });

  it("maps an unset run timeout to null (no default limit)", () => {
    state.runTimeoutSeconds = null;
    try {
      expect(loadRunConfig().runTimeoutMs).toBeNull();
    } finally {
      state.runTimeoutSeconds = 600;
    }
  });

  it("keeps an explicit run timeout in ms", () => {
    state.runTimeoutSeconds = 3600;
    try {
      expect(loadRunConfig().runTimeoutMs).toBe(3_600_000);
    } finally {
      state.runTimeoutSeconds = 600;
    }
  });
});
