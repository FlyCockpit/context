-- cockpit_context:transactional
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- cockpit_context:history-capture (records the history table for the commit marker; keep it here)
DO $cockpit_context$ BEGIN PERFORM set_config('cockpit_context.history', coalesce(to_regclass('_prisma_migrations')::oid::text, ''), true); END $cockpit_context$;

-- Release migration: 1 migration(s) added since v1.0.0, concatenated in order by `pnpm db:release-squash` Never edit; replaces.json lists what it replaces (docs/schema-migrations.md § Releases).

-- cockpit_context:from 20261206130956_add_usage_ledger
-- CreateTable
CREATE TABLE "usage_ledger" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "runId" TEXT NOT NULL,
    "entrySeq" INTEGER NOT NULL DEFAULT 0,
    "runDelta" INTEGER NOT NULL DEFAULT 1,
    "ownerId" TEXT,
    "mcpAgentTokenId" TEXT,
    "mcpGrantId" TEXT,
    "origin" "ConversationOrigin",
    "kind" "AgentRunKind" NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cachedInputTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsdMicros" INTEGER NOT NULL DEFAULT 0,
    "unpricedCalls" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "usage_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "usage_ledger_runId_entrySeq_key" ON "usage_ledger"("runId", "entrySeq");

-- CreateIndex
CREATE INDEX "usage_ledger_recordedAt_idx" ON "usage_ledger"("recordedAt");

-- CreateIndex
CREATE INDEX "usage_ledger_kind_recordedAt_idx" ON "usage_ledger"("kind", "recordedAt");

-- CreateIndex
CREATE INDEX "usage_ledger_ownerId_recordedAt_idx" ON "usage_ledger"("ownerId", "recordedAt");

-- CreateIndex
CREATE INDEX "usage_ledger_ownerId_kind_recordedAt_idx" ON "usage_ledger"("ownerId", "kind", "recordedAt");

-- CreateIndex
CREATE INDEX "usage_ledger_mcpAgentTokenId_recordedAt_idx" ON "usage_ledger"("mcpAgentTokenId", "recordedAt");

-- CreateIndex
CREATE INDEX "usage_ledger_mcpGrantId_recordedAt_idx" ON "usage_ledger"("mcpGrantId", "recordedAt");

-- AddForeignKey
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_mcpAgentTokenId_fkey" FOREIGN KEY ("mcpAgentTokenId") REFERENCES "mcp_agent_token"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_mcpGrantId_fkey" FOREIGN KEY ("mcpGrantId") REFERENCES "mcp_grant"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill finished runs and any runs that have already recorded usage.
INSERT INTO "usage_ledger" (
    "id",
    "createdAt",
    "recordedAt",
    "runId",
    "entrySeq",
    "runDelta",
    "ownerId",
    "mcpAgentTokenId",
    "mcpGrantId",
    "origin",
    "kind",
    "inputTokens",
    "outputTokens",
    "cachedInputTokens",
    "costUsdMicros",
    "unpricedCalls"
)
SELECT
    'backfill_' || r."id",
    r."createdAt",
    COALESCE(r."finishedAt", r."updatedAt", r."createdAt"),
    r."id",
    0,
    1,
    r."ownerId",
    c."mcpAgentTokenId",
    c."mcpGrantId",
    c."origin",
    r."kind",
    r."inputTokens",
    r."outputTokens",
    r."cachedInputTokens",
    r."costUsdMicros",
    r."unpricedCalls"
FROM "agent_run" r
LEFT JOIN "conversation" c ON c."id" = r."conversationId"
WHERE r."status" IN ('COMPLETED', 'FAILED', 'STOPPED', 'INTERRUPTED')
   OR r."inputTokens" > 0
   OR r."outputTokens" > 0
   OR r."cachedInputTokens" > 0
   OR r."costUsdMicros" > 0
   OR r."unpricedCalls" > 0
ON CONFLICT ("runId", "entrySeq") DO NOTHING;

-- cockpit_context:commit-marker (lets the runner prove this transaction committed; keep it last)
DO $cockpit_context$ DECLARE history text := current_setting('cockpit_context.history', true); BEGIN IF history <> '' THEN EXECUTE format('UPDATE %s SET "logs" = %L WHERE "id" = (SELECT "id" FROM %s WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL ORDER BY "started_at" DESC LIMIT 1)', history::oid::regclass, 'cockpit_context:committed', history::oid::regclass); END IF; END $cockpit_context$;
COMMIT;
