import prisma, { type Prisma } from "@cockpit-context/db";
import type { z } from "zod";

import { cursorPage, cursorPageInput, pageTake, withCursor } from "./lib/pagination";

export { recordAdminAudit } from "./lib/admin-audit";
export { getAdminSpendSummary } from "./lib/spend";
export { listAdminJobs, listAdminJobsInput } from "./routers/admin-jobs";
export {
  deleteAdminStorage,
  deleteAdminStorageInput,
  listAdminStorage,
  listAdminStorageInput,
} from "./routers/admin-storage";
export {
  createPackage,
  createPackageInput,
  deletePackage,
  deletePackageInput,
  getPackage,
  getPackageInput,
  listPackages,
  listPackagesInput,
  updatePackage,
  updatePackageInput,
} from "./routers/packages";
export {
  approveProposal,
  approveProposalInput,
  listProposals,
  listProposalsInput,
  rejectProposal,
  rejectProposalInput,
} from "./routers/proposals";
export { refreshRepository, refreshRepositoryInput } from "./routers/repositories";
export { cursorPageInput };

const keyMetadata = {
  id: true,
  name: true,
  fingerprint: true,
  createdAt: true,
} satisfies Prisma.SshKeySelect;

/** Only the caller's key identifiers and display metadata are available over MCP. */
export async function listSshKeyMetadata(input: z.output<typeof cursorPageInput>, ownerId: string) {
  const rows = await prisma.sshKey.findMany({
    where: withCursor({ ownerId }, "createdAt", input.cursor, "desc"),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: pageTake(input.limit),
    select: keyMetadata,
  });
  const page = cursorPage(rows, input.limit, "createdAt");
  return {
    items: page.items.map(({ id, name, fingerprint, createdAt }) => ({
      id,
      name,
      fingerprint,
      createdAt,
    })),
    nextCursor: page.nextCursor,
  };
}

/** Run status and accounting for the credential's owner. No transcript or tool results. */
export async function listRecentRuns(input: z.output<typeof cursorPageInput>, ownerId: string) {
  const rows = await prisma.agentRun.findMany({
    where: withCursor({ ownerId }, "createdAt", input.cursor, "desc"),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: pageTake(input.limit),
    select: {
      id: true,
      createdAt: true,
      startedAt: true,
      finishedAt: true,
      conversationId: true,
      parentRunId: true,
      kind: true,
      status: true,
      inputTokens: true,
      outputTokens: true,
      cachedInputTokens: true,
      costUsdMicros: true,
      unpricedCalls: true,
    } satisfies Prisma.AgentRunSelect,
  });
  const page = cursorPage(rows, input.limit, "createdAt");
  return { items: page.items, nextCursor: page.nextCursor };
}
