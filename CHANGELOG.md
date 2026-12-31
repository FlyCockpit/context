# Changelog

All notable changes are documented here using [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) conventions and [Semantic Versioning](https://semver.org/).

## [1.3.0] - 2026-12-31

### Added

- `query_dependency` accepts a plain package name such as `zod` or `@orpc/server` when exactly one of your packages has that name. With several matches it lists each full identifier instead of guessing.
- `COCKPIT_CONTEXT_MAX_RUN_COST_USD` (default 5 USD): a spending limit per investigation, shared by its helpers and retries. Part of it is held back for a final answer. It needs a provider that reports prices ([docs/deploy.md](./docs/deploy.md)).

### Changed

- Investigations no longer have a default limit of 100 steps or 600 seconds. They end when they finish or reach their spending limit. When the provider reports no prices, or the spending limit is 0, a 600-second limit still applies. **Upgrade note:** values you already set for `COCKPIT_CONTEXT_MAX_ITERATIONS` and `COCKPIT_CONTEXT_RUN_TIMEOUT_SECONDS` stay in force; remove them from `.env` to use the new defaults.
- Queries for packages outside your list (`COCKPIT_CONTEXT_EPHEMERAL_QUERIES_ENABLED`) no longer stop after 15 steps. Their 120-second limit stays, followed by a short final answer. **Upgrade note:** set `COCKPIT_CONTEXT_EPHEMERAL_MAX_ITERATIONS=15` to keep the old step limit.

### Fixed

- MCP tools never answer with an empty error, and an investigation that ends without an answer reports a failure with the reason. A version that does not exist names nearby tags.
- The first start waits for the database before it checks for existing accounts and prints the `[bootstrap]` token.
- A wrong password when turning off two-factor sign-in is shown under the password field.
- Lists and panels inside a page no longer trap scrolling at their edges.

### Security

- Changing your password also cancels password-reset links that were sent earlier.
- Updated `js-yaml` and `mysql2` to versions without known advisories, and refreshed the other dependencies.

## [1.2.0] - 2026-12-17

### Added

- Scoped MCP API tokens and OAuth grants. Worker agents can use read-only credentials, and administrators can explicitly authorize catalog management and operations tools on `/mcp`. Existing credentials retain their read and proposal permissions.
- Opt-in ephemeral dependency queries (`COCKPIT_CONTEXT_EPHEMERAL_QUERIES_ENABLED`) supporting deterministic multi-ecosystem resolution, explicit public `git_url` lookups, and read-only TTL-pruned storage without adding unindexed packages to the catalog.

### Changed

- Undoing an account archive lifts the ban. Revoked OAuth connections and MCP tokens stay revoked.
- New MCP tokens, fallback password links, and authenticator setup secrets and recovery codes are hidden by default, with controls to reveal or copy them.

### Security

- Updated Node.js to 26.15.1 to address CVE-2026-143945 and refreshed workspace dependencies.

## [1.1.1] - 2026-12-08

### Fixed

- Investigation and MCP tool schemas now work with every supported model provider, including tools without arguments on Gemini Responses.
- New authenticator enrollments use the configured app name and logo.

## [1.1.0] - 2026-12-06

### Added

- Durable append-only usage ledger and aggregate spend reporting: instance-wide UTC spend totals (`Today (UTC)`, `This month (UTC)`, `All time`, split between questions and overview summaries with no per-user breakdown) on Admin → Overview, each user's own `This month (UTC)` total on Conversations, per-token and per-OAuth-connection monthly spend on Access pages, and formatted cost plus `unpriced` flags on MCP (`cost_usd_formatted`, `unpriced`) and API conversation responses ([docs/product.md](./docs/product.md), [docs/mcp.md](./docs/mcp.md#query-cost), [docs/access-matrix.md](./docs/access-matrix.md)).
- `compose.release.yaml` overlay to run the published multi-arch `ghcr.io/flycockpit/context` release image for both `app` and `backup` without building locally ([docs/deploy.md](./docs/deploy.md)).
- Signed SLSA build-provenance attestations for published multi-arch container images, plus BuildKit secret-mount support for optional `TURBO_TOKEN` during image builds.

### Fixed

- Quiet production access logs omit successful `GET`/`HEAD` `/health`, `/ready`, and static asset requests while keeping errors and API/page traffic. Unclaimed first-admin `[bootstrap]` token notices now re-print the same token every 5 minutes until an account exists (and stop permanently once claimed), keeping the token easy to find in short container log views. Deployment docs now lead with the published image and include a One-click (Dokploy) quick start ([docs/deploy.md](./docs/deploy.md#one-click-dokploy)).
- Long and multi-line toasts now wrap cleanly under a short localized status title (`en-US` and `es-MX`), fit 320 px phone viewports without overflow or clipping, and announce once to screen readers. Also fixed toast stacking above dialogs, dialog header bleed, SSH key textarea growth, and host-scan focus.
- Initial locale loading no longer drops translations after a fixed 3-second cutoff and retries transient load failures.

### Security

- Session and auth cookies now use the RFC 6265bis `__Host-` prefix (`__Host-cockpit-context.*`, `Secure`, `HttpOnly`, `Path=/`, no `Domain`) on HTTPS and production deployments, keeping unprefixed cookies for plain-HTTP local development. **Upgrade note:** upgrading from 1.0.0 causes a one-time browser sign-out because legacy `__Secure-cockpit-context.*` cookies are no longer read; users sign in again cleanly without a redirect loop, and MCP API tokens and OAuth connections are unaffected ([docs/hosting.md](./docs/hosting.md#session-cookies)).
- Password-reset and email-verification emails now deliver asynchronously off the HTTP request path so known and unknown accounts receive identical responses without exposing lookup or SMTP latency ([docs/access-matrix.md](./docs/access-matrix.md)).
- RSA SSH keys under 2048 bits are refused across imports, package assignments, host-key confirmations, and scans, and git-over-SSH enforces `RequiredRSASize=2048`. Weak keys stored by 1.0.0 are kept (never deleted) but marked "Too weak" and blocked from cloning, with a count shown on Admin → Overview ([docs/mcp.md](./docs/mcp.md)).
- Upgraded Better Auth (`better-auth`, `@better-auth/oauth-provider`, `@better-auth/mcp`, `@better-auth/cimd`) from `1.7.18` to `1.7.29`, listed `security@flycockpit.app` for private vulnerability reports, and refreshed dependencies conservatively within semver ranges (all ≥7 days old, zero new audit or release-age exceptions).

## [1.0.0] - 2026-12-03

### Added

- First release of Cockpit Context.
- Source-grounded dependency investigations over MCP at requested package versions or Git refs.
- Web management of packages, proposals, repository checkouts and live conversations, with steering, stop and follow-ups.
- OAuth and revocable per-user API tokens, private SSH dependencies and one-time-key snapshots.
- Confined search/read and sandboxed TypeScript/JavaScript and Python language-server tools, bounded runs and cache pruning.
- Single-container application with PostgreSQL metadata, in-process jobs, administrator controls, committed schema migrations and database backup/restore tooling. Backups are opt-in (`BACKUP_ENABLED=true`, which then requires a usable destination); `TRUST_PROXY_HOPS` defaults to `0`, so set `1` behind Traefik, Dokploy, Caddy or a Cloudflare Tunnel, `2` for a tunnel into a local proxy; `pnpm doctor:app` warns when a deployment leaves it at `0`. MCP calls and live views stream a keepalive every 15 s, so a home server behind a Cloudflare Tunnel (which answers 524 after its origin read timeout) serves long investigations ([docs/deploy.md](./docs/deploy.md), [docs/backup-restore.md](./docs/backup-restore.md)).
- Web actions never hold a request open on Git: starting a web conversation opens it at once and resolves the version (cloning or fetching) in its first run, with progress, a client-safe failure reason and **Ask again** (nearest tags included) in the conversation (`conversations.retry`, `agent_run.failure`); creating, approving or updating a snapshot package clones or refreshes in the background with the pasted key in memory only (`repository.snapshotSync*`); deleting a clone, checkout or snapshot package waits at most 10 s for the repository lock (`REPOSITORY_BUSY`) and removes files in the background; every mail send has a 40 s budget and the two-factor code is sent after the response; a 5-minute stale-work sweep closes orphaned runs and snapshot syncs ([docs/deploy.md](./docs/deploy.md#home-server-behind-a-cloudflare-tunnel)).
- Banned users are refused by every authenticated procedure, MCP credential and Better-Auth route except sign-out, at the next session read (there is no session cookie cache); a ban made through the app also closes their open conversation streams and MCP requests and stops their runs. Every admin gate uses the one `checkAdminAuthority` rule ([docs/access-matrix.md](./docs/access-matrix.md)).
- MCP `query_dependency` and `get_query_result` results report the finished query's model spend as `usage` (`cost_usd_micros`, `priced`, input, output and cached input tokens, `model`), summed over the main run and its helper runs. An unpriced model call makes the cost unknown (`priced: false`, `cost_usd_micros: null`), never 0; runs record unpriced calls in `agent_run.unpricedCalls`, and a model call that fails after reporting usage keeps its tokens. The dashboard's conversation header and list rows mark such a cost as a lower bound (`≥ $0.04, some calls unpriced`) or unknown, never as a plain total. A reused result reports zero new spend in `usage` and the shared investigation's spend in `original_usage`; callers count a query's `usage` once per `query_id` ([docs/mcp.md](./docs/mcp.md#query-cost)).
- Helper agents (`delegate_explore`) are bounded per investigation by `COCKPIT_CONTEXT_MAX_PARALLEL_HELPERS` (default 5 at once) and `COCKPIT_CONTEXT_MAX_HELPERS` (default 10 in total across all its calls). One call starts 2 up to the parallel limit (1 when either limit is 1); a call past the total runs only the briefs that still fit and the agent continues with its own tools. Admin → Settings shows both ([docs/deploy.md](./docs/deploy.md#configuration)).
- Conversations can be filtered by package and origin, searched by title and pinned to the signed-in home (at most 12, reorderable); a question whose run ended without an answer can be asked again ([docs/product.md](./docs/product.md)).
- MCP API tokens can be regenerated: the new secret keeps the name, flags and expiry, and the old one stops at once ([docs/mcp.md](./docs/mcp.md)). Undo after archiving a user restores the MCP and OAuth connections that archive revoked; a plain restore does not.
- Password hashes are sealed under a key derived from `BETTER_AUTH_SECRET`, rotated through `BETTER_AUTH_SECRET_PREVIOUS`; a database sealed under another secret refuses to start, so keep the secret with, but separate from, its backups ([docs/development.md](./docs/development.md#password-pepper)).
- A password reset revokes the user's sessions, trusted devices, MCP tokens and OAuth grants. Only a link mailed to an address verifies it; an invite link shown to the administrator instead verifies nothing and, with SMTP configured, stops working once the account is active.
- The first account must be the bootstrap administrator, even with open sign-up; the web app reloads instead of showing or writing another account's data after the signed-in user changes.
- Release images for linux/amd64 and linux/arm64 as `ghcr.io/flycockpit/context:<version>`.
