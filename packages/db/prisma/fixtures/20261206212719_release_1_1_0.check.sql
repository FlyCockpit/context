-- from 20261206130956_add_usage_ledger.check.sql
-- Every SELECT returns zero violating rows; behavioral probes always roll back
-- and create their own rollback-scoped probe rows so release-upgrade checks that
-- omit later-migration fixture files pass cleanly.
SELECT expected.name AS missing_index FROM (VALUES
 ('usage_ledger_runId_entrySeq_key'),
 ('usage_ledger_recordedAt_idx'),
 ('usage_ledger_kind_recordedAt_idx'),
 ('usage_ledger_ownerId_recordedAt_idx'),
 ('usage_ledger_ownerId_kind_recordedAt_idx'),
 ('usage_ledger_mcpAgentTokenId_recordedAt_idx'),
 ('usage_ledger_mcpGrantId_recordedAt_idx')
) AS expected(name) WHERE NOT EXISTS
 (SELECT FROM pg_indexes i WHERE i.schemaname = current_schema() AND i.indexname = expected.name);

SELECT expected.name AS ledger_fk_not_set_null FROM (VALUES
 ('usage_ledger_ownerId_fkey'),
 ('usage_ledger_mcpAgentTokenId_fkey'),
 ('usage_ledger_mcpGrantId_fkey')
) AS expected(name) WHERE NOT EXISTS
 (SELECT FROM pg_constraint WHERE conname = expected.name AND contype = 'f' AND confdeltype = 'n');

SELECT 'backfill main' AS violation
 WHERE EXISTS (SELECT FROM agent_run WHERE id = 'fx_run_done')
   AND NOT EXISTS (
     SELECT FROM usage_ledger
      WHERE "runId" = 'fx_run_done'
        AND "entrySeq" = 0
        AND "runDelta" = 1
        AND "ownerId" = 'fx_owner'
        AND "mcpAgentTokenId" = 'fx_token'
        AND "mcpGrantId" IS NULL
        AND origin = 'MCP'
        AND kind = 'MAIN'
   );

SELECT 'backfill helper' AS violation
 WHERE EXISTS (SELECT FROM agent_run WHERE id = 'fx_run_helper')
   AND NOT EXISTS (
     SELECT FROM usage_ledger
      WHERE "runId" = 'fx_run_helper'
        AND "entrySeq" = 0
        AND "runDelta" = 1
        AND "ownerId" = 'fx_owner'
        AND "mcpAgentTokenId" = 'fx_token'
        AND "mcpGrantId" IS NULL
        AND origin = 'MCP'
        AND kind = 'HELPER'
   );

SELECT 'live zero-usage run backfilled' AS violation WHERE EXISTS
 (SELECT FROM usage_ledger WHERE "runId" = 'fx_run_live');

SELECT id AS invalid_summary_fixture FROM usage_ledger
 WHERE id = 'fx_ledger_summary'
   AND (kind <> 'SUMMARY' OR origin IS NOT NULL OR "costUsdMicros" <> 4400 OR "entrySeq" <> 0 OR "runDelta" <> 1);

SELECT id AS invalid_run_delta FROM usage_ledger
 WHERE ("entrySeq" = 0 AND "runDelta" <> 1)
    OR ("entrySeq" > 0 AND "runDelta" <> 0)
    OR "entrySeq" < 0;

DO $cockpit_context_fixture$
DECLARE refused boolean;
BEGIN
  BEGIN
    INSERT INTO "user" (id, name, email, role)
    VALUES ('fx_ul_user', 'Ledger Probe', 'ledger-probe@example.invalid', 'user');
    INSERT INTO mcp_agent_token (id, "userId", name, "lookupPrefix", "secretDigest", "allowPropose", "autoApprove")
    VALUES ('fx_ul_tok', 'fx_ul_user', 'Probe token', 'probe-prefix', 'probe-digest', true, false);
    INSERT INTO conversation (id, "ownerId", "packageIdentifier", origin, "mcpAgentTokenId", title)
    VALUES ('fx_ul_conv', 'fx_ul_user', 'npm:probe', 'MCP', 'fx_ul_tok', 'Probe question');
    INSERT INTO usage_ledger (
      id, "recordedAt", "runId", "entrySeq", "runDelta", "ownerId", "mcpAgentTokenId",
      origin, kind, "inputTokens", "outputTokens", "costUsdMicros", "unpricedCalls"
    ) VALUES
      ('fx_ul_row_0', '2026-12-31T23:59:00Z', 'fx_ul_run', 0, 1, 'fx_ul_user', 'fx_ul_tok', 'MCP', 'MAIN', 100, 20, 2000, 0),
      ('fx_ul_row_1', '2027-01-01T00:01:00Z', 'fx_ul_run', 1, 0, 'fx_ul_user', 'fx_ul_tok', 'MCP', 'MAIN', 150, 30, 2500, 0),
      ('fx_ul_sum',   '2027-01-01T00:02:00Z', 'fx_ul_run_sum', 0, 1, 'fx_ul_user', NULL, NULL, 'SUMMARY', 400, 50, 4400, 0);

    -- Duplicate (runId, entrySeq) must be refused while distinct entrySeq deltas succeed.
    refused := false;
    BEGIN
      INSERT INTO usage_ledger (id, "runId", "entrySeq", "runDelta", kind)
      VALUES ('fx_ul_dup', 'fx_ul_run', 0, 1, 'MAIN');
    EXCEPTION WHEN unique_violation THEN refused := true;
    END;
    IF NOT refused THEN RAISE EXCEPTION 'Usage ledger (runId, entrySeq) unique constraint was lost'; END IF;

    -- Deleting the conversation must leave ledger rows and attribution intact.
    DELETE FROM conversation WHERE id = 'fx_ul_conv';
    IF (SELECT count(*) FROM usage_ledger WHERE "runId" = 'fx_ul_run' AND "ownerId" = 'fx_ul_user' AND "mcpAgentTokenId" = 'fx_ul_tok') <> 2 THEN
      RAISE EXCEPTION 'Usage ledger did not survive conversation deletion';
    END IF;

    -- Deleting the MCP token must SetNull mcpAgentTokenId while keeping ownerId intact.
    DELETE FROM mcp_agent_token WHERE id = 'fx_ul_tok';
    IF (SELECT count(*) FROM usage_ledger WHERE "runId" = 'fx_ul_run' AND "ownerId" = 'fx_ul_user' AND "mcpAgentTokenId" IS NULL) <> 2 THEN
      RAISE EXCEPTION 'Usage ledger mcpAgentTokenId SetNull was lost';
    END IF;

    -- Deleting the user must SetNull ownerId while preserving all spend rows.
    DELETE FROM "user" WHERE id = 'fx_ul_user';
    IF (SELECT count(*) FROM usage_ledger WHERE "runId" IN ('fx_ul_run', 'fx_ul_run_sum') AND "ownerId" IS NULL) <> 3 THEN
      RAISE EXCEPTION 'Usage ledger did not survive user deletion with SetNull';
    END IF;

    RAISE SQLSTATE 'ZX001' USING MESSAGE = 'rollback successful fixture probe';
  EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL;
  END;
END $cockpit_context_fixture$;
