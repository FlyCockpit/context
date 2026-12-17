/**
 * Every failure the git layer reports to a caller. `code` is the stable,
 * machine-readable contract: the routers map it to an ORPCError and a
 * translated message, and the job handlers use `permanent` to decide whether a
 * retry can help. `message` is English operator detail (logs, `lastError`),
 * never a user-facing string, and never contains key material.
 */
export type RepoErrorCode =
  /** The remote URL is malformed, uses a refused scheme, or carries userinfo. */
  | "INVALID_REMOTE_URL"
  /** The remote host is (or resolves to) a loopback/private/link-local/metadata address. */
  | "PRIVATE_ADDRESS"
  /** DNS lookup for the remote host failed. */
  | "HOST_UNRESOLVABLE"
  /** An SSH remote needs an SSH key and none was given. */
  | "SSH_KEY_REQUIRED"
  /** The SSH key does not exist or is not the caller's. */
  | "SSH_KEY_NOT_FOUND"
  /** The SSH key is still referenced by a package. */
  | "SSH_KEY_IN_USE"
  /** The pasted private key could not be parsed. */
  | "SSH_KEY_INVALID"
  /** The pasted private key is passphrase-protected and no passphrase was given. */
  | "SSH_KEY_PASSPHRASE_REQUIRED"
  /** The passphrase does not decrypt the pasted private key. */
  | "SSH_KEY_PASSPHRASE_INVALID"
  /** The passphrase is longer than the 1023 UTF-8 bytes OpenSSH reads from askpass. */
  | "SSH_KEY_PASSPHRASE_TOO_LONG"
  /** The passphrase holds a CR, LF or NUL, where OpenSSH would cut it short. */
  | "SSH_KEY_PASSPHRASE_LINE_BREAK"
  /** The key type is not one we accept (DSA, unknown). */
  | "SSH_KEY_UNSUPPORTED"
  /**
   * An RSA key under 2048 bits (openssh.ts `MIN_RSA_BITS`): refused on import,
   * and a stored one is no longer used until its owner replaces it.
   */
  | "SSH_KEY_WEAK_RSA"
  /** The caller already has a key with this fingerprint. */
  | "SSH_KEY_DUPLICATE"
  /** `COCKPIT_CONTEXT_ENCRYPTION_KEYS` is unset, or lacks the version a row was written with. */
  | "ENCRYPTION_UNAVAILABLE"
  /** The stored SSH key failed GCM authentication (tampered, moved between rows, or wrong key bytes). */
  | "SSH_KEY_UNREADABLE"
  /** No pinned or user-confirmed host key for an SSH host: confirm one first. */
  | "HOST_KEY_UNCONFIRMED"
  /**
   * An RSA host key under 2048 bits: refused at confirmation, and a stored one
   * is skipped, so a host with only such keys needs a stronger key confirmed.
   */
  | "HOST_KEY_WEAK_RSA"
  /** The host name or port given for a host-key scan or confirmation is invalid. */
  | "INVALID_HOST"
  /** `ssh-keyscan` returned no usable keys. */
  | "HOST_SCAN_FAILED"
  /** The known-host row does not exist or is not the caller's. */
  | "KNOWN_HOST_NOT_FOUND"
  /** A ref or version string is not something we will hand to git. */
  | "INVALID_REF"
  /** Neither a tag, a branch nor a commit matched `ref`. */
  | "REF_NOT_FOUND"
  | "PACKAGE_SNAPSHOT_REF_MISSING"
  /** No candidate tag (or npm gitHead) matched `version`. */
  | "VERSION_NOT_FOUND"
  /** The repository row does not exist. */
  | "REPOSITORY_NOT_FOUND"
  /** The checkout row does not exist. */
  | "CHECKOUT_NOT_FOUND"
  /** A run holds a lease on the checkout; it cannot be deleted now. */
  | "CHECKOUT_LEASED"
  /** A clone, fetch or checkout holds the repository's lock longer than a request may wait. */
  | "REPOSITORY_BUSY"
  /** git exited non-zero (clone/fetch/worktree). */
  | "GIT_FAILED"
  /** git ran past its time budget and was killed. */
  | "GIT_TIMEOUT"
  /** An ephemeral (unindexed) query names a package or repository no public source has. */
  | "EPHEMERAL_SOURCE_NOT_FOUND"
  /** An ephemeral source exceeds the download, extracted-size or file-count caps. */
  | "EPHEMERAL_TOO_LARGE"
  /** An ephemeral source archive is malformed or holds a refused entry (link, device, traversal). */
  | "EPHEMERAL_ARCHIVE_INVALID";

export type RepoErrorDetails = {
  /** Up to 10 semver-sorted tag names near the requested version. */
  nearestTags?: string[];
  /** For HOST_KEY_UNCONFIRMED / HOST_KEY_WEAK_RSA: the host and port to confirm. */
  host?: string;
  port?: number;
  /** For INVALID_REMOTE_URL: which rule failed. */
  reason?: string;
};

/** Codes a retry can never fix; job handlers turn them into PermanentJobError. */
const PERMANENT_CODES: ReadonlySet<RepoErrorCode> = new Set<RepoErrorCode>([
  "INVALID_REMOTE_URL",
  "PRIVATE_ADDRESS",
  "SSH_KEY_REQUIRED",
  "SSH_KEY_NOT_FOUND",
  "SSH_KEY_INVALID",
  "SSH_KEY_UNSUPPORTED",
  "SSH_KEY_WEAK_RSA",
  "ENCRYPTION_UNAVAILABLE",
  "SSH_KEY_UNREADABLE",
  "HOST_KEY_UNCONFIRMED",
  "HOST_KEY_WEAK_RSA",
  "INVALID_REF",
  "REPOSITORY_NOT_FOUND",
  "PACKAGE_SNAPSHOT_REF_MISSING",
  "CHECKOUT_NOT_FOUND",
  "EPHEMERAL_SOURCE_NOT_FOUND",
  "EPHEMERAL_TOO_LARGE",
  "EPHEMERAL_ARCHIVE_INVALID",
]);

export class RepoError extends Error {
  readonly code: RepoErrorCode;
  readonly details: RepoErrorDetails;

  constructor(
    code: RepoErrorCode,
    message: string,
    details: RepoErrorDetails = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RepoError";
    this.code = code;
    this.details = details;
  }

  get permanent(): boolean {
    return PERMANENT_CODES.has(this.code);
  }
}

export function isRepoError(error: unknown): error is RepoError {
  return error instanceof RepoError;
}

/** Longest error text kept on a row (`Repository.lastError`, `Checkout.lastError`). */
export const MAX_LAST_ERROR_LENGTH = 2_000;

/** `lastError` of a clone or checkout that a restart cut off. */
export const INTERRUPTED_BY_RESTART = "Interrupted by a server restart; retry to continue.";

/**
 * The text kept in `lastError`. A RepoError leads with its code
 * (`GIT_FAILED: git clone failed: …`) so {@link repositoryFailureReason} can
 * classify the row without parsing English.
 */
export function lastErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const text = isRepoError(error) ? `${error.code}: ${message}` : message;
  return text.length > MAX_LAST_ERROR_LENGTH ? `${text.slice(0, MAX_LAST_ERROR_LENGTH)}…` : text;
}

/**
 * Why a clone or fetch failed, as a fixed reason the web can explain with a
 * next step. Never the stored text itself: that is operator detail and may
 * hold git's own output (docs/access-matrix.md).
 */
export type RepositoryFailureReason =
  | "auth"
  | "notFound"
  | "unreachable"
  | "hostKey"
  | "timeout"
  | "interrupted"
  | "invalidUrl"
  | "privateAddress"
  | "sshKey"
  | "weakSshKey"
  | "weakHostKey"
  | "snapshot"
  | "other";

const REASON_BY_CODE: Partial<Record<RepoErrorCode, RepositoryFailureReason>> = {
  INVALID_REMOTE_URL: "invalidUrl",
  PRIVATE_ADDRESS: "privateAddress",
  HOST_UNRESOLVABLE: "unreachable",
  HOST_KEY_UNCONFIRMED: "hostKey",
  HOST_KEY_WEAK_RSA: "weakHostKey",
  SSH_KEY_WEAK_RSA: "weakSshKey",
  SSH_KEY_REQUIRED: "sshKey",
  SSH_KEY_NOT_FOUND: "sshKey",
  SSH_KEY_INVALID: "sshKey",
  SSH_KEY_UNSUPPORTED: "sshKey",
  SSH_KEY_UNREADABLE: "sshKey",
  ENCRYPTION_UNAVAILABLE: "sshKey",
  GIT_TIMEOUT: "timeout",
};

/** git's own words for the common remote failures (LANG=C), most specific first. */
const GIT_OUTPUT_REASONS: ReadonlyArray<[RegExp, RepositoryFailureReason]> = [
  [/host key verification failed/i, "hostKey"],
  // An https host asking who we are: GitHub and GitLab answer an unknown (often
  // mistyped) repository with 401, the same as a private one, so read it as
  // "not found or private" rather than an access problem with a key.
  [/could not read username for 'https?:/i, "notFound"],
  [
    /permission denied \(publickey|authentication failed|could not read (username|password)|terminal prompts disabled|access denied|returned error: 40[13]\b/i,
    "auth",
  ],
  [
    /repository not found|does not appear to be a git repository|returned error: 404\b|not found/i,
    "notFound",
  ],
  [
    /could not resolve host|connection refused|connection timed out|network is unreachable|no route to host|could not connect|failed to connect|connection reset/i,
    "unreachable",
  ],
  [/timed out after/i, "timeout"],
];

const CODE_PREFIX = /^([A-Z][A-Z_]+): /;

/**
 * The failure reason to show for a repository row: any reason while it is
 * `FAILED`; for a usable (`READY`) clone whose last fetch failed, only a weak
 * RSA key refusal, since that will not clear until the owner replaces the key.
 * A snapshot keeps only "Snapshot operation failed." in `lastError`; its
 * failed sync's code (`snapshotSyncError`) names a weak-key refusal instead.
 */
export function visibleFailureReason(
  status: string,
  lastError: string | null,
  snapshotSyncError: string | null = null,
): RepositoryFailureReason | null {
  const snapshotReason = snapshotSyncError
    ? REASON_BY_CODE[snapshotSyncError as RepoErrorCode]
    : undefined;
  if (snapshotReason === "weakSshKey" || snapshotReason === "weakHostKey") return snapshotReason;
  if (status === "FAILED") return repositoryFailureReason(lastError);
  const reason = repositoryFailureReason(lastError);
  return reason === "weakSshKey" || reason === "weakHostKey" ? reason : null;
}

export function repositoryFailureReason(lastError: string | null): RepositoryFailureReason {
  if (!lastError) return "other";
  if (lastError === INTERRUPTED_BY_RESTART) return "interrupted";
  if (lastError.startsWith("Snapshot operation failed.")) return "snapshot";
  const code = CODE_PREFIX.exec(lastError)?.[1] as RepoErrorCode | undefined;
  const byCode = code ? REASON_BY_CODE[code] : undefined;
  if (byCode) return byCode;
  for (const [pattern, reason] of GIT_OUTPUT_REASONS) {
    if (pattern.test(lastError)) return reason;
  }
  return "other";
}
