import {
  approveProposal,
  approveProposalInput,
  createPackage,
  createPackageInput,
  cursorPageInput,
  deleteAdminStorage,
  deleteAdminStorageInput,
  deletePackage,
  deletePackageInput,
  getAdminSpendSummary,
  getPackage,
  getPackageInput,
  listAdminJobs,
  listAdminJobsInput,
  listAdminStorage,
  listAdminStorageInput,
  listPackages,
  listPackagesInput,
  listProposals,
  listProposalsInput,
  listRecentRuns,
  listSshKeyMetadata,
  recordAdminAudit,
  refreshRepository,
  refreshRepositoryInput,
  rejectProposal,
  rejectProposalInput,
  updatePackage,
  updatePackageInput,
} from "@cockpit-context/api/mcp-admin";
import { MCP_ADMIN_SCOPE } from "@cockpit-context/auth/mcp-config";
import prisma from "@cockpit-context/db";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import { credentialKey, isMcpIdentityLive } from "../credentials";
import { defineTool, type McpToolContext, McpToolError } from "./types";

/** These fields are omittable on the MCP wire. "clear" represents a null update. */
const packageOptions = {
  sshKeyId: updatePackageInput.shape.sshKeyId.unwrap().unwrap().optional(),
  subdirectory: updatePackageInput.shape.subdirectory.unwrap().unwrap().optional(),
  tagPattern: updatePackageInput.shape.tagPattern.unwrap().unwrap().optional(),
  defaultRef: updatePackageInput.shape.defaultRef.unwrap().unwrap().optional(),
  notes: updatePackageInput.shape.notes.unwrap().unwrap().optional(),
};
const clear = z
  .array(z.enum(["sshKeyId", "subdirectory", "tagPattern", "defaultRef", "notes"]))
  .max(5)
  .optional()
  .describe("Fields to unset. Omit fields you want to keep.");
const packageChanges = { ...packageOptions, clear };
const packageEdits = updatePackageInput.extend(packageChanges).strict();
const proposalEdits = approveProposalInput
  .omit({ oneTimeKey: true })
  .extend(packageChanges)
  .strict();

function withClearedFields({ clear: fields, ...values }: z.output<typeof packageEdits>) {
  if (fields?.some((field) => values[field] !== undefined)) {
    throw new McpToolError("BAD_REQUEST", "Supply either a new value or clear the field.");
  }
  return {
    ...values,
    sshKeyId: fields?.includes("sshKeyId") ? null : values.sshKeyId,
    subdirectory: fields?.includes("subdirectory") ? null : values.subdirectory,
    tagPattern: fields?.includes("tagPattern") ? null : values.tagPattern,
    defaultRef: fields?.includes("defaultRef") ? null : values.defaultRef,
    notes: fields?.includes("notes") ? null : values.notes,
  };
}

function adminTool<Schema extends z.ZodType>(
  name: string,
  description: string,
  input: Schema,
  run: (input: z.output<Schema>, ownerId: string, ctx: McpToolContext) => Promise<unknown>,
  write = false,
) {
  return defineTool({
    name,
    description,
    scope: MCP_ADMIN_SCOPE,
    input,
    async run(args, ctx) {
      const { identity, signal } = ctx;
      signal.throwIfAborted();
      try {
        const result = await run(args, identity.userId, ctx);
        if (write) {
          recordAdminAudit({
            action: "mcp.catalog_write",
            actorUserId: identity.userId,
            details: { tool: name, credential: credentialKey(identity.credential) },
          });
        }
        return result;
      } catch (error) {
        if (error instanceof ORPCError && error.status < 500) {
          // The shared services construct these errors from fixed text. Storage,
          // transport and unexpected errors stay behind the generic MCP error.
          const reason = z
            .object({
              reason: z
                .string()
                .regex(/^[A-Z_]+$/)
                .max(64),
            })
            .safeParse(error.data);
          throw new McpToolError(reason.success ? reason.data.reason : error.code, error.message);
        }
        throw error;
      }
    },
  });
}

/** A destructive operation may wait for a package or repository lock. */
function authorizeRemoval({ identity, signal }: McpToolContext) {
  return {
    signal,
    async authorize() {
      if (!(await isMcpIdentityLive(identity, prisma, true))) {
        throw new McpToolError("NOT_FOUND", "Catalog write not authorized");
      }
    },
  };
}

export const adminTools = [
  adminTool(
    "list_packages",
    "List your catalog packages and their default version refs.",
    listPackagesInput,
    listPackages,
  ),
  adminTool(
    "get_package",
    "Read a catalog package, its notes and recent checkouts.",
    getPackageInput,
    getPackage,
  ),
  adminTool(
    "create_package",
    "Add a catalog package with its Git URL, saved SSH key, and optional version ref and notes.",
    createPackageInput.omit({ oneTimeKey: true }).extend(packageOptions).strict(),
    createPackage,
    true,
  ),
  adminTool(
    "update_package",
    "Edit a catalog package's display name, source, saved SSH key, version ref or other metadata.",
    packageEdits,
    (input, ownerId) => updatePackage(withClearedFields(input), ownerId),
    true,
  ),
  adminTool(
    "delete_package",
    "Delete your catalog package by ID.",
    deletePackageInput,
    (input, ownerId, ctx) => deletePackage(input, ownerId, authorizeRemoval(ctx)),
    true,
  ),
  adminTool(
    "refresh_repository",
    "Queue a fetch of the cached repository for one of your packages. The first query creates the cache.",
    refreshRepositoryInput,
    refreshRepository,
    true,
  ),
  adminTool(
    "list_repository_cache",
    "List cached repositories and their checkouts across the instance.",
    listAdminStorageInput.extend({ limit: z.number().int().min(1).max(10).default(5) }),
    listAdminStorage,
  ),
  adminTool(
    "delete_repository_cache",
    "Delete a cached repository across the instance. Active checkouts are protected unless force is true.",
    deleteAdminStorageInput.omit({ kind: true }),
    (input, _ownerId, ctx) =>
      deleteAdminStorage({ ...input, kind: "repository" }, authorizeRemoval(ctx)),
    true,
  ),
  adminTool(
    "list_proposals",
    "List pending or decided proposals for your catalog.",
    listProposalsInput,
    listProposals,
  ),
  adminTool(
    "approve_proposal",
    "Approve your proposal and add the package, optionally adjusting its source and metadata.",
    proposalEdits,
    (input, ownerId) => approveProposal(withClearedFields(input), ownerId),
    true,
  ),
  adminTool(
    "reject_proposal",
    "Reject your proposal with an optional reason.",
    rejectProposalInput,
    rejectProposal,
    true,
  ),
  adminTool(
    "list_ssh_keys",
    "List your saved SSH keys' IDs, names, fingerprints and creation times.",
    cursorPageInput,
    listSshKeyMetadata,
  ),
  adminTool(
    "list_recent_runs",
    "List your recent agent runs with status and usage counts.",
    cursorPageInput,
    listRecentRuns,
  ),
  adminTool(
    "get_usage_summary",
    "Read instance-wide UTC usage totals for today, this month, and all time.",
    z.object({}),
    () => getAdminSpendSummary(),
  ),
  adminTool(
    "list_sync_jobs",
    "List repository fetch jobs across the instance and their current status.",
    listAdminJobsInput.omit({ type: true }),
    async (input) => {
      const { items, nextCursor } = await listAdminJobs({ ...input, type: "repository.fetch" });
      return { items: items.map(({ lastError: _lastError, ...item }) => item), nextCursor };
    },
  ),
];
