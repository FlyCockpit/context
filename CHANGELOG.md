# Changelog

All notable changes are documented here using [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) conventions and [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Added `compose.release.yaml` for running the published `ghcr.io/flycockpit/context` release image consistently for both `app` and `backup` without building locally ([docs/deploy.md](./docs/deploy.md)).
- Release workflow now publishes signed SLSA build-provenance attestations for the multi-arch container image index (`actions/attest-build-provenance`, pushed to GHCR), and `Dockerfile` now accepts optional `TURBO_TOKEN` via a BuildKit secret mount instead of `ARG`/`ENV`.

### Security

- Upgraded the Better Auth family (`better-auth`, `@better-auth/oauth-provider`, `@better-auth/mcp`, `@better-auth/cimd`) from `1.7.18` to `1.7.29` (no schema migration), picking up upstream OAuth cross-client refresh-token revocation fixes and adapting `credential-setup-adapter` so password-reset locks and spend admission run before 1.7.29's duplicate-verification cleanup.
- RSA SSH keys under 2048 bits are refused: importing one (saved or one-time), choosing one for a package, and confirming such a host key now fail with a clear, translated reason (`SSH_KEY_WEAK_RSA`, `HOST_KEY_WEAK_RSA`), and a host scan no longer offers them. Every git-over-SSH connection also sets `RequiredRSASize=2048` (OpenSSH's default is 1024). Keys stored by 1.0.0 are kept, never deleted, but no longer used: Access → SSH keys and Known hosts mark them "Too weak", clones that need them fail with a reason that says how to replace them (also in MCP errors), and the admin overview counts them. No database migration ([docs/mcp.md](./docs/mcp.md)).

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
