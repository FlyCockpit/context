-- Synthetic ledger entry for a checkout overview summary run (no conversation,
-- no MCP credential, null origin).
INSERT INTO usage_ledger (
  id, "recordedAt", "runId", "ownerId", "mcpAgentTokenId", "mcpGrantId",
  origin, kind, "inputTokens", "outputTokens", "cachedInputTokens",
  "costUsdMicros", "unpricedCalls"
) VALUES (
  'fx_ledger_summary', '2026-01-02', 'fx_run_summary', 'fx_owner', NULL, NULL,
  NULL, 'SUMMARY', 1200, 300, 100, 4400, 0
);
