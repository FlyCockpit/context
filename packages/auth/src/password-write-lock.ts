import { AsyncLocalStorage } from "node:async_hooks";
import prisma from "@cockpit-context/db";
import { RESET_PASSWORD_IDENTIFIER_PREFIX, RESET_PASSWORD_PATH } from "./password-reset-links.js";
import { readBodyFields } from "./request-body-field.js";
import { ADMIN_CREATE_USER_PATH, getAllowedUserCreationMode } from "./user-creation-policy.js";

const CHANGE_PASSWORD_PATH = "/change-password";
export const PASSWORD_WRITE_PATHS: ReadonlySet<string> = new Set([
  CHANGE_PASSWORD_PATH,
  RESET_PASSWORD_PATH,
]);

const passwordWrites = new Map<string, Promise<void>>();
const requestWrite = new AsyncLocalStorage<{
  path: string;
  active: boolean;
  acquiredAt: Date;
}>();

/** Context runs one app replica. Wait for the user's prior write before acquiring DB locks. */
export async function serializePasswordWrite<T>(userId: string, run: () => Promise<T>): Promise<T> {
  const previous = passwordWrites.get(userId);
  const { promise, resolve } = Promise.withResolvers<void>();
  passwordWrites.set(userId, promise);
  await previous;
  try {
    return await run();
  } finally {
    if (passwordWrites.get(userId) === promise) passwordWrites.delete(userId);
    resolve();
  }
}

type SessionLookup = (
  headers: Headers,
) => Promise<{ user: { id: string }; session: { id: string } } | null>;

async function passwordWriteTarget(
  path: string,
  request: Request,
  getSession: SessionLookup,
): Promise<{ userId: string; sessionId?: string } | null> {
  if (path === CHANGE_PASSWORD_PATH) {
    const session = await getSession(request.headers);
    return session ? { userId: session.user.id, sessionId: session.session.id } : null;
  }
  if (path !== RESET_PASSWORD_PATH) return null;

  // Match Better Auth's body-token then query-token resolution.
  const { token: bodyToken } = await readBodyFields(request.clone(), { token: 512 });
  const token = bodyToken ?? new URL(request.url).searchParams.get("token");
  if (!token) return null;
  const row = await prisma.verification.findFirst({
    where: { identifier: `${RESET_PASSWORD_IDENTIFIER_PREFIX}${token}` },
    select: { value: true },
  });
  return row ? { userId: row.value } : null;
}

/** The whole handler, including its revocation hooks, runs inside the user's mutex. */
export async function withPasswordWriteLock(
  path: string,
  request: Request,
  run: () => Promise<Response>,
  { getSession }: { getSession: SessionLookup },
): Promise<Response> {
  const target = await passwordWriteTarget(path, request, getSession);
  if (!target) return run();

  return serializePasswordWrite(target.userId, async () => {
    if (target.sessionId) {
      // A reset ahead of this change may have deleted the caller's session.
      const live = await prisma.session.findFirst({
        where: { id: target.sessionId, userId: target.userId, expiresAt: { gt: new Date() } },
        select: { id: true },
      });
      if (!live) {
        return Response.json({ code: "UNAUTHORIZED", message: "Unauthorized" }, { status: 401 });
      }
    }

    // Grant time: only after the mutex was granted and the live-session recheck
    // passed, using the same single-replica app clock that stamps every
    // reset-password verification row (both admin-issued and forgot-password),
    // so a change fencing its reset-link cleanup uses a cutoff nothing minted
    // before this write could fall after. Never reset by `finally`: a queued
    // write that reads the store after its `run` returned (or failed) must
    // still see when its lock was granted.
    const write = { path, active: true, acquiredAt: new Date() };
    try {
      return await requestWrite.run(write, run);
    } finally {
      write.active = false;
    }
  });
}

export function passwordWriteLockHeld(): boolean {
  return requestWrite.getStore()?.active === true;
}

/** When this request's password-write lock was granted, or `undefined` outside one. */
export function passwordWriteLockAcquiredAt(): Date | undefined {
  return requestWrite.getStore()?.acquiredAt;
}

export function assertPasswordWriteLocked(): void {
  if (!passwordWriteLockHeld()) {
    throw new Error(
      "Password write refused: the request does not hold the user's password-write lock.",
    );
  }
}

/** Only new accounts created by sign-up or an authorized invite can write without the mutex. */
export function guardPasswordAccountCreate(
  account: { password?: string | null },
  context: { path?: string } | null | undefined,
): void {
  if (!account.password) return;
  if (context?.path === "/sign-up/email") return;
  if (context?.path === ADMIN_CREATE_USER_PATH && getAllowedUserCreationMode() === "admin-invite")
    return;
  assertPasswordWriteLocked();
}

export function guardPasswordAccountUpdate(data: Record<string, unknown>): void {
  if ("password" in data && data.password !== undefined) assertPasswordWriteLocked();
}

export function isResetPasswordWrite(): boolean {
  const write = requestWrite.getStore();
  return write?.active === true && write.path === RESET_PASSWORD_PATH;
}
