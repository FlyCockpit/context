import prisma, { type Prisma } from "@cockpit-context/db";
import { BASE_ERROR_CODES, type BetterAuthOptions } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError } from "better-auth/api";
import { announceUserSessionsRevoked } from "./ban.js";
import { revokeCredentialsAfterPasswordReset } from "./credential-revocation.js";
import { lockUserCredentials, revokeUserCredentialsInTransaction } from "./oauth-revocation.js";
import {
  admitResetSpend,
  CREDENTIAL_PROVIDER_ID,
  deleteResetLinks,
  inviteStateSelect,
  isInvitePending,
  lockCredentialSetup,
  RESET_PASSWORD_IDENTIFIER_PREFIX,
} from "./password-reset-links.js";
import {
  assertPasswordWriteLocked,
  isResetPasswordWrite,
  serializePasswordWrite,
} from "./password-write-lock.js";

type Adapter = ReturnType<ReturnType<typeof prismaAdapter>>;

/** Call inside the per-user password mutex, on the activation transaction client. */
async function lockActivation(tx: Prisma.TransactionClient, userId: string) {
  await lockUserCredentials(tx, userId);
  await lockCredentialSetup(tx, userId);
}

/**
 * Global transactions stay OFF. Only the reset's existing adapter transaction
 * is real. Verification writes and IdP inserts use short local transactions;
 * signup locale reads, SMTP and callback network work never sit inside one.
 */
export function createCredentialSetupAdapter(
  { emailConfigured }: { emailConfigured: boolean },
  database: typeof prisma = prisma,
) {
  return (options: BetterAuthOptions): Adapter => {
    const admittedResets = new WeakMap<Prisma.TransactionClient, Map<string, string>>();
    const make = (client: typeof prisma | Prisma.TransactionClient) =>
      prismaAdapter(client, { provider: "postgresql" })(options);
    const bind = (inner: Adapter, tx?: Prisma.TransactionClient): Adapter => {
      const admitResetRow = async (row: { identifier: string; value: string }) => {
        if (!row.identifier.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX)) return;
        if (!tx || !isResetPasswordWrite())
          throw new Error("Reset consumption requires its password transaction");
        assertPasswordWriteLocked();
        const token = row.identifier.slice(RESET_PASSWORD_IDENTIFIER_PREFIX.length);
        let admitted = admittedResets.get(tx);
        const existingOwner = admitted?.get(token);
        if (existingOwner !== undefined) {
          if (existingOwner !== row.value) {
            throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
          }
          return;
        }
        await lockUserCredentials(tx, row.value);
        if (!(await admitResetSpend(tx, token, { emailConfigured }))) {
          throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
        }
        if (!admitted) {
          admitted = new Map<string, string>();
          admittedResets.set(tx, admitted);
        }
        admitted.set(token, row.value);
      };
      const verificationWrite = async <T>(
        args: Parameters<Adapter["update"]>[0],
        write: (adapter: Adapter) => Promise<T>,
      ): Promise<T> => {
        // /verify-email uses updateUserByEmail; IdP activation uses id.
        // Email is immutable. Require scalar, case-sensitive equality before
        // lookup, locks or writes: one selector must identify exactly one user.
        if (
          args.where.length !== 1 ||
          !["id", "email"].includes(args.where[0]!.field) ||
          (args.where[0]!.operator && args.where[0]!.operator !== "eq") ||
          args.where[0]!.mode === "insensitive" ||
          typeof args.where[0]!.value !== "string"
        ) {
          throw new Error("Activation requires an exact user selector");
        }
        const target = await inner.findOne<{ id: string }>({ model: "user", where: args.where });
        if (!target) return write(inner);
        const userId = target.id;
        if (tx) {
          // Reset already holds password-write/credential; never reacquire them.
          await lockCredentialSetup(tx, userId);
          const result = await write(inner);
          await deleteResetLinks(tx, userId);
          return result;
        }
        return serializePasswordWrite(userId, () =>
          database.$transaction(async (client) => {
            await lockActivation(client, userId);
            const result = await write(make(client));
            await deleteResetLinks(client, userId);
            return result;
          }),
        );
      };
      return {
        ...inner,
        // BA consults this AFTER transaction failure to decide whether queued
        // hooks must run for writes that could not roll back. Advertise the
        // selective reset truth per request, without mutating shared options.
        options: inner.options && {
          ...inner.options,
          adapterConfig: {
            ...inner.options.adapterConfig,
            get transaction() {
              return isResetPasswordWrite() ? inner.transaction : false;
            },
          },
        },
        transaction: async (callback) => {
          if (tx || !isResetPasswordWrite()) return callback(bind(inner, tx));
          return database.$transaction((client) => callback(bind(make(client), client)));
        },
        deleteMany: async (args) => {
          if (args.model.toLowerCase() === "verification" && tx && isResetPasswordWrite()) {
            const hasOr = args.where.some((clause) => clause.connector === "OR");
            const idClause = hasOr
              ? undefined
              : args.where.find(
                  (clause) =>
                    clause.field === "identifier" &&
                    (!clause.operator || clause.operator === "eq") &&
                    clause.mode !== "insensitive" &&
                    typeof clause.value === "string" &&
                    clause.value.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX),
                );
            if (idClause && typeof idClause.value === "string") {
              // Better Auth 1.7.29's consumeVerificationValue runs deleteMany to
              // clear older duplicate rows before consumeOne. Admit the reset
              // spend (and acquire the user credential/setup locks) before any
              // write in tx.
              const [row] = await inner.findMany<{ identifier: string; value: string }>({
                model: "verification",
                where: [{ field: "identifier", value: idClause.value }],
                sortBy: { field: "createdAt", direction: "desc" },
                limit: 1,
              });
              if (row) await admitResetRow(row);
            }
          }
          return inner.deleteMany(args);
        },
        consumeOne: async (args) => {
          if (args.model.toLowerCase() !== "verification") return inner.consumeOne(args);
          const row = await inner.findOne<{ identifier: string; value: string }>({ ...args });
          if (row) await admitResetRow(row);
          return inner.consumeOne(args);
        },
        update: async <T>(args: Parameters<Adapter["update"]>[0]): Promise<T | null> => {
          if (args.model.toLowerCase() !== "user" || args.update.emailVerified !== true)
            return inner.update<T>(args);
          return verificationWrite(args, (writer) => writer.update<T>(args));
        },
        updateMany: async (args) => {
          if (args.model.toLowerCase() !== "user" || args.update.emailVerified !== true)
            return inner.updateMany(args);
          return verificationWrite(args, (writer) => writer.updateMany(args));
        },
        create: async <T extends Record<string, unknown>, R = T>(args: {
          model: string;
          data: Omit<T, "id">;
          select?: string[];
          forceAllowId?: boolean;
        }): Promise<R> => {
          const model = args.model.toLowerCase();
          if (
            model === "verification" &&
            typeof args.data.identifier === "string" &&
            args.data.identifier.startsWith(RESET_PASSWORD_IDENTIFIER_PREFIX)
          ) {
            const userId = args.data.value;
            if (typeof userId !== "string" || userId.length === 0)
              throw new Error("Reset verification requires a user id");
            const write = (adapter: Adapter) =>
              adapter.create<Record<string, unknown>, R>({
                ...args,
                // Stamp under the setup lock from the same app clock that
                // stamps password-write lock acquisition and admin-issued links.
                data: { ...args.data, createdAt: new Date() },
              });
            if (tx) {
              await lockCredentialSetup(tx, userId);
              return write(inner);
            }
            return database.$transaction(async (client) => {
              await lockCredentialSetup(client, userId);
              return write(make(client));
            });
          }
          if (model !== "account" || args.data.providerId === "credential")
            return inner.create<T, R>(args);
          if (tx) throw new Error("IdP linking cannot nest inside a reset transaction");
          const userId = args.data.userId;
          if (typeof userId !== "string") throw new Error("IdP link requires a user id");
          return serializePasswordWrite(userId, async () => {
            const { result, pending } = await database.$transaction(async (client) => {
              await lockActivation(client, userId);
              // Capture before account insertion or a subsequent verifying user write.
              const state = await client.user.findUnique({
                where: { id: userId },
                select: inviteStateSelect(new Date()),
              });
              const pending = state !== null && isInvitePending(state);
              if (pending) {
                await client.account.updateMany({
                  where: { userId, providerId: CREDENTIAL_PROVIDER_ID },
                  data: { password: null },
                });
                await revokeUserCredentialsInTransaction(client, userId, { revokeSessions: true });
              }
              const result = await make(client).create<T, R>(args);
              await deleteResetLinks(client, userId);
              return { result, pending };
            });
            // Finish the sweep before Better Auth issues the IdP session.
            if (pending) {
              try {
                await revokeCredentialsAfterPasswordReset(userId);
              } finally {
                announceUserSessionsRevoked(userId);
              }
            }
            return result;
          });
        },
      };
    };
    return bind(make(database));
  };
}
