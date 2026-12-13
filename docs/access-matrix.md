# Users, roles and access matrix

Read this before changing any procedure, route gate or schema field. The table headings and procedure cells are consumed by `scripts/check-access-matrix.ts`; update them in the same change as the procedure.

## Roles

| Role | Who |
|---|---|
| Anonymous | Not signed in; can view public pages and available authentication flows. |
| User | Owns packages, proposals, SSH keys, known hosts, MCP credentials and conversations. |
| Admin | User rights over their own data, plus user management, instance settings, jobs, backup status and repository storage management. |

Admins cannot read another user's packages, conversations, summary overrides, keys or tokens. They cannot impersonate users, set another user's password or email directly, or list their sessions. Invites provide a one-time set-password link, never a password. The one password path is `users.passwordLink`: an admin can issue a one-time set-password link for a non-admin account that signs in with a password. With SMTP it goes only to the user's mailbox (a failed send revokes it); without SMTP the admin sees it once, so on such a server an admin could use it to set that user's password. Every link is audited, and admin accounts never receive one (demote first, itself a visible action). Only a link mailed to the address verifies it when spent, recorded per link after the mail was accepted. A link the admin was shown (the invite email failed) sets the password and verifies nothing, and with SMTP it works only while the account is still a pending invite: once the invitee verifies their address, links an SSO identity or signs in, the reset endpoint refuses it like an expired link (`isResetLinkRedeemable` in `packages/auth/src/password-reset-links.ts`). Setting a password by any link deletes the user's other links. Role demotion, archive and deletion preserve the last verified active admin through a shared Serializable transaction; role changes require named confirmation and are audited. The HTTP admin-plugin allowlist is empty: every `/api/auth/admin/*` endpoint and method is refused at the HTTP gate, including profile updates, unban, session revocation and future plugin endpoints. The server-side invite call remains available under its creation grant. Archive and removal revoke sessions owned by the target and sessions issued through their impersonation; demotion from admin revokes sessions issued through their impersonation in the same transaction. Admins create accounts only through `users.invite`: Better-Auth's own `/api/auth/admin/create-user` route is refused over HTTP, and no admin route can change an address or mark it verified (the admin role lacks `set-email`); a new account arrives verified only from an SSO sign-in, or on a server without SMTP, where every account is (`refuseUnprovedUserCreation` in `packages/auth/src/user-creation-policy.ts`). Storage administrators can see repository URLs, sizes, last use and private owners, and delete caches. The host/database operator necessarily has infrastructure access; these are application permissions.

## Ownership rules

Queries scope packages, proposals, credentials, conversations, runs and turns to the acting user. Foreign IDs return NOT_FOUND. MCP identity comes from its credential, never a tool argument. API tokens authorize MCP tools only, never browser procedures or admin functions.

A banned user (permanent, or a temporary ban that has not lapsed) has no access: every authenticated procedure refuses the session (`checkSessionAccess` in `packages/api/src/index.ts`, which `checkAdminAuthority` also starts with) with UNAUTHORIZED, or NOT_FOUND on the 404-hidden admin procedures, including a session issued before the ban, and MCP credentials of a banned user are refused. Session cookie caching is disabled, so each session read resolves the current database row. Every supported ban path also deletes the user's sessions (`users.archive` and account removal; the parallel admin-plugin access writes are blocked at the HTTP gate), so the next session read refuses them, including requests carrying their old session cookie. Better-Auth's own routes (`/api/auth/*`: profile update, 2FA, OAuth consent and continue, and the rest) refuse a banned user's surviving session with 401, except sign-out, and delete that user's sessions (`bannedSessionGuard`, `packages/auth/src/banned-session-guard.ts`), on the next request; a failed session lookup there fails the request instead of passing it. Open live subscriptions (`conversations.watch`, `conversations.activity`) are closed with UNAUTHORIZED when the ban is announced, without delivering anything they had buffered (`packages/api/src/lib/live-streams.ts`), and each new one re-reads the ban state from the database when it opens, so stream admission independently enforces the ban. A ban written straight to the database announces nothing: it reaches streams that open afterwards, not ones already open. An MCP request in flight (a streamed `query_dependency`, a parked `get_query_result`) is aborted and its response ended when the ban is announced (`createMcpRequestHandler`), and every announced ban stops the user's runs.

Public HTTPS repository clones, checkouts and generated overviews can be shared through each user's own packages. Private SSH repositories are owner-isolated even when URLs match. A user's edited overview is private. MCP proposal and auto-approval flags further restrict each credential; human account, credential and SSH management remain web actions.

## Access matrix

`implemented` rows describe shipped surfaces. New endpoints remain `planned` until their bindings exist. A dash in Enforcing procedure denotes a non-oRPC surface, documented separately in [MCP](./mcp.md).

| Feature | Status | Anonymous | User | Admin | Enforcing procedure | Notes |
|---|---|---|---|---|---|---|
| View the public landing page | implemented | read | read | read | — |  |
| Manage their own account (email, password, sessions, 2FA) | implemented | none | own | full | — |  |
| Read public app config (signup open?, email configured?, operator identity, conversation retention) | implemented | read | read | read | `appConfig` | Public configuration only; no secret values. |
| Read own home status (getting-started progress, pending-proposal badge, live-run count, MCP URL) | implemented | none | own | own | `home.status` |  |
| List own packages | implemented | none | own | own | `packages.list` |  |
| View one own package with its checkouts | implemented | none | own | own | `packages.get` |  |
| Create a package | implemented | none | own | own | `packages.create` |  |
| Edit a package (name, git URL, subdirectory, tag pattern, notes) | implemented | none | own | own | `packages.update` |  |
| Update an own snapshot with a pasted SSH key (optionally save it) | implemented | none | own | own | `packages.updateSnapshot` | One-time credentials remain request-local unless explicitly saved. |
| Delete a package | implemented | none | own | own | `packages.delete` |  |
| Look up a git URL from the package registry | implemented | none | yes | yes | `packages.lookupRegistry` |  |
| List own pending and decided proposals | implemented | none | own | own | `proposals.list` |  |
| Approve a proposal (creates the package) | implemented | none | own | own | `proposals.approve` |  |
| Reject a proposal | implemented | none | own | own | `proposals.reject` |  |
| List checkouts behind own packages | implemented | none | own | own | `repositories.listCheckouts` |  |
| Fetch the latest default branch for an own package's repository | implemented | none | own | own | `repositories.refresh` |  |
| Delete a checkout behind an own package | implemented | none | own | own | `repositories.deleteCheckout` | Shared public cache; administrators use adminStorage.delete for any repository. |
| Edit their own version of a checkout's overview summary | implemented | none | own | own | `repositories.updateSummary` | The caller's private override; generated public overview remains shared. |
| Revert their own overview edit to the model-written one | implemented | none | own | own | `repositories.revertSummary` |  |
| Regenerate a checkout's overview summary | implemented | none | own | own | `repositories.regenerateSummary` | Replaces the shared generated overview, preserving private overrides. |
| List own SSH keys | implemented | none | own | own | `sshKeys.list` |  |
| Generate an SSH key | implemented | none | own | own | `sshKeys.generate` |  |
| Import an SSH private key | implemented | none | own | own | `sshKeys.import` | Saved private keys are encrypted and never returned. |
| Delete an SSH key | implemented | none | own | own | `sshKeys.delete` |  |
| List own confirmed known hosts | implemented | none | own | own | `knownHosts.list` |  |
| Scan a host's SSH fingerprint for confirmation | implemented | none | yes | yes | `knownHosts.scan` |  |
| Confirm a known host | implemented | none | own | own | `knownHosts.confirm` |  |
| Remove a known host | implemented | none | own | own | `knownHosts.delete` |  |
| View the built-in (pinned) host keys | implemented | none | read | read | `knownHosts.pinned` |  |
| List own MCP API tokens | implemented | none | own | own | `mcpTokens.list` | Includes bounded current UTC month spend per listed token from `usage_ledger`. |
| Create an MCP API token | implemented | none | own | own | `mcpTokens.create` | Plaintext shown once; only a digest is stored. |
| Change an MCP token's flags (propose, auto-approve) | implemented | none | own | own | `mcpTokens.update` |  |
| Regenerate an MCP API token (new secret, same name, flags and expiry; the old one is revoked at once) | implemented | none | own | own | `mcpTokens.regenerate` | Plaintext shown once; audited in the server log. |
| Revoke an MCP API token | implemented | none | own | own | `mcpTokens.revoke` |  |
| List own OAuth MCP connections | implemented | none | own | own | `mcpConnections.list` | Includes bounded current UTC month spend per listed grant from `usage_ledger`. |
| Change an OAuth connection's flags | implemented | none | own | own | `mcpConnections.update` |  |
| Revoke an OAuth MCP connection | implemented | none | own | own | `mcpConnections.revoke` |  |
| List own conversations (ongoing first; filter by package, origin, title search) | implemented | none | own | own | `conversations.list` | Includes per-conversation usage totals (`costUsdMicros`, formatted USD, tokens in/out, `unpriced`). |
| View a conversation with its runs and turns | implemented | none | own | own | `conversations.get` | Includes per-run and conversation usage totals (`costUsdMicros`, formatted USD, tokens in/out, `unpriced`). |
| Watch a run live | implemented | none | own | own | `conversations.watch` |  |
| Watch own conversations' activity (live lists) | implemented | none | own | own | `conversations.activity` |  |
| Start a web conversation about an own package | implemented | none | own | own | `conversations.create` |  |
| Send a follow-up message in a finished conversation | implemented | none | own | own | `conversations.send` |  |
| Ask again a question whose run ended without an answer | implemented | none | own | own | `conversations.retry` |  |
| Steer a running run | implemented | none | own | own | `conversations.steer` |  |
| Stop a running run | implemented | none | own | own | `conversations.stop` |  |
| Delete a conversation | implemented | none | own | own | `conversations.delete` |  |
| List own pinned conversations | implemented | none | own | own | `pins.list` | Only pins whose conversation the caller still owns. |
| Pin an own conversation to the home | implemented | none | own | own | `pins.pin` | At most 12 pins. |
| Unpin a conversation | implemented | none | own | own | `pins.unpin` |  |
| Reorder own pins | implemented | none | own | own | `pins.reorder` |  |
| Read the conversation retention period | implemented | none | read | read | `conversations.retention` |  |
| Read own UTC monthly and daily question spend | implemented | none | own | own | `conversations.spendSummary` | Durable aggregates from `usage_ledger` scoped to the caller (`MAIN` + `HELPER` runs; excludes shared `SUMMARY` runs); survives conversation deletion. |
| Automatic deletion of inactive conversations | implemented | none | none | none | — |  |
| List own dependencies over MCP | implemented | none | own | own | — |  |
| Ask a dependency question over MCP | implemented | none | own | own | — |  |
| Propose a package over MCP | implemented | none | own | own | — |  |
| Approve an MCP OAuth connection (consent page) | implemented | none | own | own | — |  |
| Register an MCP OAuth client (dynamic registration) | implemented | yes | yes | yes | — |  |
| Admin dashboard and user management | implemented | none | none | full | `users.list` | Administrative user management; no impersonation or credential access. |
| Send a user a one-time set-password link | implemented | none | none | full | `users.passwordLink` | Single use, bound to the user, 7-day expiry, supersedes earlier links; refused for admins (demote first), archived and SSO-only accounts; audited. With SMTP it is emailed only to the user, and a failed send revokes it and returns an error, never the link; without SMTP the admin receives it once to pass on. |
| Sign in as another user, set their password or email directly, list their sessions | implemented | none | none | none | — |  |
| Change site settings (signup toggle) | implemented | none | none | full | `settings.update` |  |
| View the effective server configuration (COCKPIT_CONTEXT_* limits, model names, OpenRouter/SMTP/backups configured, conversation retention, operator identity, LSP tools and their sandbox: mechanism, Landlock ABI, active protections) | implemented | none | none | full | `settings.runtimeConfig` | Effective configuration; secret presence is reported as booleans. |
| View the admin overview figures (active and archived user counts, storage used, failed job count, sign-up open, counts of stored RSA SSH and host keys under 2048 bits, instance-wide UTC spend totals) | implemented | none | none | full | `adminOverview.stats` | Counts and instance-wide totals only (today UTC, this month UTC, all time; questions vs overview summaries); no per-user rows or breakdowns. |
| View backup freshness on the admin dashboard | implemented | none | none | full | `adminBackups.status` | Off-site freshness monitoring, independent of backup scheduling. |
| View storage across all repositories | implemented | none | none | full | `adminStorage.list` |  |
| Delete any clone or checkout | implemented | none | none | full | `adminStorage.delete` |  |
| Run storage pruning now | implemented | none | none | full | `adminStorage.prune` |  |
| View background jobs | implemented | none | none | full | `adminJobs.list` |  |
| Retry a failed background job | implemented | none | none | full | `adminJobs.retry` |  |

## Sensitive boundaries

Before changing the password or consuming a forgot-password or set-password link, a pre-sweep atomically deletes all of the user's sessions and revokes their MCP personal/API tokens and OAuth grants, access tokens, refresh tokens and remembered consent under the credential-issuance lock; after Better Auth commits the reset, a second full session/credential sweep runs as defense in depth. Both sweeps also delete the user’s pending two-factor sign-in challenges, their OTP and attempt-counter rows, and trusted-device verification rows under the same lock. There is no session cookie cache or secondary storage; every session read checks the current database row, including requests carrying an old session cookie. Credential issuance rechecks the live session under the same database lock. A pre-sweep verification-lookup or revocation failure is logged and returns 503 with the password and reset token intact. The reset alone uses a real adapter transaction: authoritative eligibility, consumption of the token and its mailbox-bound mailed proof, deletion of competing links, email verification and the password write share one client and commit together. A failure rolls these writes back, allowing retry with the same token; the independent pre-sweep remains committed, so old sessions remain revoked while the old password is unchanged. A post-sweep failure is logged and rethrown after the password, mailbox verification and competing-link deletion have committed. A shown link never verifies an address. The existing private mode without SMTP still permits an active password account's admin-issued link; its authoritative admission uses the current email configuration and introduces no new proof kind. This app has no machine enrollment or host/node credential model; its standing MCP API tokens and OAuth grants are included in both sweeps.

An authorized internal IdP account insertion captures pending-invite state before linking. Under the same three locks it clears a pending invite's prior password and revokes old sessions, pending two-factor rows and standing MCP credentials on the insertion transaction. Grant generations remain tombstones; OAuth access, refresh and consent rows are deleted in dependency order. A second committed sweep catches old-password rows inserted before that clearing commit. Session-revocation notification runs in finally after that sweep, closing conversation streams and MCP exchanges admitted during cleanup without banning the user or stopping runs. Account insertion returns only after this cleanup, before Better Auth creates the legitimate IdP session. Failed insertion transactions roll back both linking and cleanup; a final-sweep failure fails linking after the password was cleared and still announces teardown. Verified active accounts keep their existing passwords and credentials, and fresh SSO signup remains supported. The pinned default requires local email verification for ordinary implicit linking, so pending invitations remain denied over the default HTTP SSO path; the protected internal seam grants no new provider trust, linking exemption, session exemption, signup flag or forced-SSO exception.

Successful resets fence in-flight password proof (`packages/auth/src/password-sign-in-fence.ts`). Password sign-in snapshots the credential fingerprint before verification, checks it before insertion, and checks again after the session or 2FA challenge commits. Two-factor code steps require the matching challenge fingerprint; both sweeps remove its challenge, fence, OTP, attempt counter and trusted-device rows. Other session creation requires a live parent row before AND after insertion (including 2FA enable/disable and enrolment). Unknown paths and missing contexts are refused. Admin impersonation and direct password-setting remain forbidden by the existing admin role; the fence grants no authority. Session refresh updates an existing row and cannot resurrect a deleted row. Both reset sweeps delete ALL owned sessions. A change with sign-out-other-devices keeps only its returned token and revokes standing MCP credentials; a change without it retains other sessions by the user's choice.

Password changes, resets and activation for the same user serialize in the app process. The mutex holds through the password handler and its revocation hooks. A change waiting behind a reset rechecks its live session and writes nothing if the reset deleted it. A reset waiting behind a change runs last. Password-bearing account creates and updates require the mutex, except for a new user's signup or server-granted invite. Better Auth's admin role forbids direct password setting and the account hooks also refuse unlocked server-only writes.

Lock order is **password-write mutex → user credential transaction lock → set-password-link transaction lock**. Credential minting and revocation share the user credential lock, with a live-session recheck for session-authorized mints. OAuth refresh reuses an existing grant. Reset tombstones that generation permanently, and both MCP admission and a later refresh reject the tombstone. Set-password link minting and spending and account activation use `lockCredentialSetup` in `password-reset-links.ts`. The process-local delivery gate refuses duplicate sends, holds no DB connection and is separate from reset. SMTP and mutex waits occur outside database transactions. The reset adapter transaction keeps the token, mailbox proof, password write and link cleanup atomic. Activation accepts exact scalar user ID or immutable email selectors and uses one transaction for the update and link cleanup.

Reachable Better Auth 1.7.29 session creation (enabled plugins: admin, twoFactor, optional genericOAuth, JWT, MCP/OAuth provider, CIMD and app guards):

| Pinned source in `better-auth/dist/` | Endpoint and proof |
|---|---|
| `api/routes/sign-in.mjs:355` | `/sign-in/email`: password fingerprint fence |
| `api/routes/sign-up.mjs:266` | `/sign-up/email`: only without SMTP, new credential fingerprint recorded by the account before-hook and checked before/after insert |
| `api/routes/update-user.mjs:177` | `/change-password`: password-write lock and its live-parent recheck; Better Auth deletes that parent before rotating |
| `plugins/two-factor/verify-two-factor.mjs:33` | `/two-factor/verify-totp`, `verify-otp`, `verify-backup-code`: challenge fingerprint, or live parent for enrolment |
| `plugins/two-factor/session.mjs:4` | enable/disable, TOTP and OTP enrolment (`replaceSession`): live parent |
| `plugins/admin/routes.mjs:607` | impersonate-user: unreachable with this app's role permissions; would still require a live parent |
| `oauth2/link-account.mjs:373` | `/callback/*`, `/sign-in/social`: IdP proof; genericOAuth installs core providers |
| `api/routes/email-verification.mjs:292` | auto-sign-in-after-verification is disabled; unexpected mint refused |

The enabled JWT/MCP/OAuth-provider/CIMD plugins contain no browser `createSession` calls. No device-authorization, API-key, magic-link or other session-minting plugin is enabled. The path list must be audited again when plugins or Better Auth change.

Session reads consult the database without a cookie-cache window; credential mints also recheck the authoritative session under the issuance lock. Reset announces teardown after the final session sweep, closing streams/MCP exchanges admitted while that sweep was in flight. Teardown still runs if the sweep fails. A raced 2FA disable may change the flag but receives no session. If the password write fails before commit, existing sessions stay deleted, but the old password still works and an in-flight sign-in may complete. The selective reset transaction rolls back token/proof changes, so retry the same link; no post-sweep runs. Post-commit cleanup failures cannot roll back a committed password, are logged as SECURITY and propagate; a credential minted before the new hash commits requires manual revocation if all post-sweep retries fail.

Saved SSH private keys are encrypted using `COCKPIT_CONTEXT_ENCRYPTION_KEYS` and never returned. One-time snapshot keys are request-local unless explicitly saved. Verify SSH fingerprints independently. Archiving an account revokes its sessions and MCP/OAuth connections and stops all of its runs (main and overview summary, queued or running); `Restore user` lifts the ban, revoked credentials stay revoked, and the archive toast `Undo` lifts the ban only for the account revision it archived. Re-archiving, deletion and password recovery supersede the toast. `users.passwordLink` is the one admin path to a user's password, and only for non-admin password accounts: with SMTP the link goes only to the user's mailbox (a failed send revokes it), but without SMTP the admin holds a link that would set the user's password, so every link writes an `[audit]` log line and the privacy notice says so. MCP credentials do not require an interactive second factor per request.

Anonymous auth endpoints do not reveal whether an address has an account. With SMTP, sign-up answers byte-identically (status, headers, body `{"token":null,"user":null}`) for a free and a registered address, verified or not: an after-hook in `packages/auth/src/signup-response.ts` replaces Better-Auth's success body (whose synthetic duplicate user lacked the admin plugin's `role`), and while sign-up is closed a 200 stands only for a real first-admin bootstrap. Open or closed is decided once per request, at its start, for both the account creation and the response, so a sign-up already admitted when an admin closes sign-up still completes; `packages/auth/src/signup-response.test.ts` pins this on the production auth handler. When nobody may self-register, `signupAvailabilityGate` refuses every sign-up with the same 403 before Better-Auth runs. While no account exists, the first-admin bootstrap is the only creation the user-create hook admits, whatever the sign-up setting: a wrong token, an unlisted address and SSO all get the same refusal, so nothing reveals `ADMIN_EMAILS` membership and a typo cannot create a plain first account. Resend verification, password-reset request and wrong-password sign-in are uniform in Better-Auth. Both password-reset (`sendResetPassword`) and email-verification (`sendVerificationEmail`) deliveries run asynchronously off the request path (`packages/auth/src/auth-email-delivery.ts`, 64 in-flight cap, server-side retries inside `sendEmail`, and a bounded post-HTTP shutdown drain), so existing and unknown accounts return the same status and body without exposing locale-lookup or SMTP latency; delivery failures are logged server-side with an allowlisted error category only and never surfaced to the requester (and a failed reset delivery never marks its link as mailed). Intended differences: the right password on an unverified account answers 403 `EMAIL_NOT_VERIFIED` and re-sends the link; a sign-up of a free address creates the account, so its own later sign-in or a concurrent duplicate can show it *was* free; and open sign-up without SMTP signs a new address in while a registered one gets 422 "already exists" (unverified open sign-up, warned about at boot; keep sign-up closed without SMTP).

Dependency content and model output are untrusted. Read tools are confined; required Landlock failure disables language-server tools. Runs have time, iteration, concurrency and rate budgets. Summary runs share the global cap but are exempt from the user main-run cap. See [product limits](./product.md#limits) and [deployment](./deploy.md).
