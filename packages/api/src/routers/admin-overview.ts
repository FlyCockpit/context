import { isSignupOpen } from "@cockpit-context/auth/signup-availability";
import prisma from "@cockpit-context/db";
import {
  isWeakRsaKey,
  isWeakRsaKeyLine,
  maxStorageBytes,
  totalStorageBytes,
} from "@cockpit-context/repos";

import { adminOr404Procedure } from "../index";
import { forEachPage, keysetWhere } from "../lib/pagination";
import { getAdminSpendSummary } from "../lib/spend";

/** Rows per page of the weak-key scans; only `ssh-rsa` rows are read. */
const WEAK_KEY_SCAN_PAGE = 500;

/**
 * How many stored SSH keys and confirmed host keys are RSA under 2048 bits:
 * kept from before that minimum, but no longer used. Derived from the stored
 * public keys (no column records it), scanning only RSA rows by keyset.
 */
async function countWeakRsaKeys(): Promise<{ sshKeys: number; knownHosts: number }> {
  let sshKeys = 0;
  let knownHosts = 0;
  await forEachPage(
    ({ take, afterId }) =>
      prisma.sshKey.findMany({
        where: { algorithm: "ssh-rsa", ...keysetWhere(afterId) },
        orderBy: { id: "asc" },
        take,
        select: { id: true, publicKey: true },
      }),
    WEAK_KEY_SCAN_PAGE,
    (rows) => {
      sshKeys += rows.filter((row) => isWeakRsaKeyLine(row.publicKey)).length;
    },
  );
  await forEachPage(
    ({ take, afterId }) =>
      prisma.knownHost.findMany({
        where: { keyType: "ssh-rsa", ...keysetWhere(afterId) },
        orderBy: { id: "asc" },
        take,
        select: { id: true, keyType: true, publicKey: true },
      }),
    WEAK_KEY_SCAN_PAGE,
    (rows) => {
      knownHosts += rows.filter((row) => isWeakRsaKey(row.keyType, row.publicKey)).length;
    },
  );
  return { sshKeys, knownHosts };
}

/**
 * One live figure per admin overview card (docs/product.md): counts and sums
 * only — no rows, emails or URLs — so the overview discloses nothing the
 * Users, Storage, Jobs and Settings pages do not already show an admin.
 * 404-hidden like the rest of /admin.
 */
export const adminOverviewRouter = {
  stats: adminOr404Procedure.handler(async () => {
    const [activeUsers, archivedUsers, totalBytes, failedJobs, signupOpen, weakRsaKeys, spend] =
      await Promise.all([
        // Same split as the Users page's `active` / `archived` filters (users.list).
        prisma.user.count({ where: { OR: [{ banned: false }, { banned: null }] } }),
        prisma.user.count({ where: { banned: true } }),
        // The recorded clone and checkout sizes the Storage page totals; no disk walk.
        totalStorageBytes(),
        // The Jobs page's `failed` filter: every failed row it can list.
        prisma.backgroundJob.count({ where: { status: "failed" } }),
        // Effective sign-up (SIGNUP_ENABLED AND the admin toggle), cached in-process.
        isSignupOpen(),
        // Counts only: owners see which of their own keys these are.
        countWeakRsaKeys(),
        // Instance-wide durable spend totals only (no per-user breakdown).
        getAdminSpendSummary(),
      ]);
    return {
      users: { active: activeUsers, archived: archivedUsers },
      storage: { totalBytes: Number(totalBytes), capBytes: Number(maxStorageBytes()) },
      jobs: { failed: failedJobs },
      settings: { signupOpen },
      weakRsaKeys,
      spend,
    };
  }),
};
