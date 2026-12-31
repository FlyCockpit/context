# Connecting coding agents (MCP)

Cockpit Context exposes its investigation agent to coding agents over the Model Context Protocol at `/mcp` on your Cockpit Context origin, for example `https://context.example.com/mcp`. A client connects as you, with either an **API token** or **OAuth**, and can only use the MCP tools below. MCP credentials are accepted only on `/mcp`.

OAuth registration, consent, revocation and `list_dependencies` tool calls are verified against the live server with Claude Code 2.1.332 and Codex CLI 0.172.0; API token setup commands were verified with the same clients over stateless Streamable HTTP.

See the [product model](./product.md) and [access matrix](./access-matrix.md) for ownership boundaries.

Tokens and OAuth connections are managed in Cockpit Context under **Access → MCP tokens** and **Access → Connections**.

## Tools

`tools/list` advertises the tools the credential can call, using portable JSON Schema. A direct call to a tool outside the credential's permissions is refused as an unknown tool. Provider-specific lowering happens when Cockpit Context sends its investigation tools to a model. [Portable tool schemas](./development.md#portable-tool-schemas)

| Scope | Tools |
|---|---|
| `mcp:read` | List dependencies, start an investigation, and retrieve your query result |
| `mcp:propose` | Submit and inspect your proposals |
| `mcp:admin` | Manage your catalog and inspect operations, with a live administrator account |

Scopes are independent. Select just `mcp:read` for worker agents that only ask dependency questions. A read credential can start model investigations billed to its owner. Existing API tokens and OAuth grants migrate with read and propose scopes, preserving their proposal flags. The legacy OAuth scope `mcp` grants read and propose only.

| Tool | What it does |
|---|---|
| `list_dependencies` | Your packages: `identifier`, `display_name`, `ecosystem`, `default_ref`, and the versions already checked out |
| `query_dependency` | `{ identifier, question, version?, ref?, wait_seconds? }`: `identifier` may be a bare name (no ecosystem prefix) when exactly one set-up package has that name; with several matches it is refused naming each full identifier. Resolves the version (cloning or fetching if needed), starts an investigation, sends progress about every 20 s, and waits up to `wait_seconds` (default and maximum `COCKPIT_CONTEXT_MCP_WAIT_SECONDS`, 900). Returns `status: "completed"` with the `answer` and `version_resolved: { sha, from }`, or `status: "running"` with a `query_id`. If a branch fetch failed and cached refs were used, `version_resolved.stale` is true with `fetched_at`; decide whether that source is fresh enough before relying on it. A finished result also carries `usage` ([Query cost](#query-cost)) |
| `get_query_result` | `{ query_id, wait_seconds? }`: waits for a running query and returns its answer, with `usage` once it has finished |
| `propose_dependency` | `{ ecosystem, name, git_url?, version?, reason }`: asks you to add a package. It waits for your approval on the Proposals page unless the connection auto-approves (never for a package that needs an SSH key) |
| `get_proposal` | `{ proposal_id }`: `pending`, `approved` (with the identifier) or `rejected` (with your reason) |

The proposal tools also require the **May propose packages** flag. Auto-approval is available only for a credential with proposing enabled and still requires human review for packages that need SSH credentials.

### Catalog and operations

The following tools require `mcp:admin` on the credential and current administrator authority on its owner. For OAuth, both the approved grant and the signed access token must include the scope. Context checks the owner against the database on every request. Demotion removes the admin tools immediately. Archiving disables the credential. The same verified-email and required two-factor policy that protects web administration applies when granting, issuing, refreshing, and using admin access.

| Tool | What it does |
|---|---|
| `list_packages`, `get_package`, `create_package`, `update_package`, `delete_package` | Manage packages owned by the credential's user. Set `gitUrl`, `sshKeyId` for an existing owned SSH key, `subdirectory`, `tagPattern`, `defaultRef` for the version or ref pin, and `notes`. Supply fields to unset in `clear`, for example `["defaultRef"]`. |
| `refresh_repository` | Queue a fetch for an own package by `packageId` and return its `jobId`. The first investigation materializes its repository cache. |
| `list_repository_cache`, `delete_repository_cache` | Inspect or delete cached repositories across the instance, under the same authority as Admin → Storage. |
| `list_proposals`, `approve_proposal`, `reject_proposal` | Review proposals for the credential owner's catalog. Approval can attach an existing owned SSH key. |
| `list_ssh_keys` | List the owner's saved key IDs, names, fingerprints and creation times. |
| `list_recent_runs` | Inspect the owner's recent run status and usage counts. |
| `get_usage_summary` | Read instance-wide UTC usage totals, matching Admin → Overview. |
| `list_sync_jobs` | Inspect repository fetch job status across the instance. |

SSH key and known-host management, user management, provider credentials, and deployment and backup secrets stay in their existing human-operated surfaces. MCP catalog write calls are audited with the acting user, credential ID and tool name.

Each connection may make `COCKPIT_CONTEXT_MCP_QUERIES_PER_HOUR` queries per hour (default 30) and `COCKPIT_CONTEXT_MCP_TOOL_CALLS_PER_MINUTE` tool calls per minute (default 120). Every token and OAuth connection has its own budget, and a person is also capped across all of their connections by `COCKPIT_CONTEXT_MCP_QUERIES_PER_USER_PER_HOUR` (default 120; 0 turns it off). A query refused by that per-person cap does not use up the connection's own budget; it answers `QUERY_LIMIT` with `retry_after_seconds`. One person may also have at most `COCKPIT_CONTEXT_MAX_QUEUED_RUNS_PER_USER` questions (default 20; 0 = unlimited) waiting for an investigation slot at once, web and MCP together; past it `query_dependency` answers `BUSY` (wait for some answers with `get_query_result`, then ask again). No role is exempt from either cap. The other MCP rate budgets (requests per IP and per credential, OAuth, consent, client registration) and every per-person budget are listed in [deploy.md](./deploy.md) and on **Admin → Settings → Rate limits**.

## Claude Code

### With an API token

1. In Cockpit Context, create an API token (Access → MCP tokens). Choose a name, an optional expiry, and the tool permissions. **Read and ask about dependencies** is selected by default. An administrator can select **Administer catalog and operations** for their local coding agent. The token (`<API_TOKEN>`) is shown once.
2. Add the server:

   ```bash
   claude mcp add --transport http cockpit-context https://context.example.com/mcp \
     --header "Authorization: Bearer <API_TOKEN>"
   ```

   Add `--scope user` to use it in every project, or `--scope project` to write it to the project's `.mcp.json` (do not commit a token: use an environment variable there, `"Authorization": "Bearer ${COCKPIT_CONTEXT_TOKEN}"`).

3. Check it with `/mcp` inside Claude Code: `cockpit-context` should be connected with the tools your token permits.

Revoking the token in Cockpit Context stops it at once.

### With OAuth (no token to copy)

```bash
claude mcp add --transport http cockpit-context https://context.example.com/mcp
```

Then run `/mcp` in Claude Code and choose **Authenticate** for `cockpit-context`. Claude Code discovers Cockpit Context's authorization server (`/.well-known/oauth-protected-resource/mcp`), registers itself, and opens your browser:

1. Sign in to Cockpit Context (the MCP sign-in page).
2. On the consent page, check the client name and the host the browser returns to (`localhost:<port>` for Claude Code), and select the permissions to grant. The admin choice appears only for administrators and only if the client explicitly requests `mcp:admin`. The client must register for that scope first. Use an API token for clients that cannot request custom OAuth scopes.
3. Allow. The browser returns to Claude Code, which stores the tokens and refreshes them itself (access tokens last 10 minutes, refresh tokens 72 hours of inactivity).

The connection appears in Cockpit Context under Access → Connections, where you can change its flags or revoke it. A revoked connection is refused at once; to reconnect, authenticate again (you will be asked to sign in again).

## Codex

The following flags were verified with `codex mcp add --help`. Codex uses its own MCP configuration, not generic `mcpServers` JSON. See [official OpenAI MCP documentation](https://developers.openai.com/codex/mcp/).

With an API token, put the token in `COCKPIT_CONTEXT_TOKEN` using your client or harness secret injection (do not commit it), then run:

```sh
codex mcp add cockpit-context --url https://context.example.com/mcp \
  --bearer-token-env-var COCKPIT_CONTEXT_TOKEN
codex mcp list
```

For OAuth, omit the bearer option and authenticate:

```sh
codex mcp add cockpit-context --url https://context.example.com/mcp
codex mcp login cockpit-context
```

Review the consent page and store credentials using the client's supported secret storage. Use one authentication method per configured server.

## First question

1. In the web dashboard, add a package (for example `npm:react`) and confirm its source URL and default ref.
2. Connect and authorize your client, then call `list_dependencies` and use the returned identifier.
3. Call `query_dependency` with that identifier, a precise question and an installed `version` or explicit `ref`. For example: `{ "identifier": "npm:react", "version": "19.3.1", "question": "Where is useState implemented?", "wait_seconds": 30 }`. Choose a version that actually exists in the package repository. A bare name (no ecosystem prefix) works when exactly one set-up package has that name; with several matches the answer names each full identifier instead of guessing.
4. A completed response contains `answer` and `version_resolved.sha`. If it returns `status: "running"`, retain `query_id` and call `get_query_result` with that ID. Do not start a duplicate query just because the HTTP wait ended.

A credential with just `mcp:read` sees the three read tools. Give an agent `mcp:propose` when you want it to request catalog additions.

## Agent harnesses

A harness (CI job, agent fleet, orchestration script) authenticates with a personal API token, exactly like a person's Claude Code. There is no separate service-account role or admin-issued token.

### Personal API token on your own account

The simplest setup runs the harness as you, with your own packages and SSH keys:

1. **Create.** Sign in, open **Access → MCP tokens** and create a token. Give it a name that identifies the harness or the component (for example `ci-review-bot`), and choose an expiry: any date up to one year ahead, or never. The `cockpit_context_…` value is shown **once**; Cockpit Context keeps only a lookup prefix and an HMAC digest, so a lost token cannot be shown again, only replaced. Each account may hold 50 active tokens, and creating tokens has its own hourly budget.
2. **Store.** Put it in the harness's secret store and pass it as `Authorization: Bearer <API_TOKEN>` (for example from `COCKPIT_CONTEXT_TOKEN`, as in [Codex](#codex)). Never commit it or print it in job logs.
3. **What it can do.** Grant the harness only `mcp:read` to list packages, start investigations and read its account's results. Include `mcp:propose` only when the harness needs to request additions, leaving auto-approval off when you want to review changes. Keep an admin token on the administrator's local client.
4. **Limits.** Each token has its own per-connection query and tool-call budgets, and all of your tokens and OAuth connections share your account's run concurrency and per-person caps (see [Tools](#tools) and [deploy.md](./deploy.md)). Creating more tokens does not buy more capacity than the per-person caps allow.
5. **Rotate and revoke.** **Access → MCP tokens** lists every token with its prefix, flags, last use and state. You can rename it or change its flags, and **Revoke** stops it on the next request; a revoked or expired token gets 401. To rotate, choose **Regenerate**: it shows a new secret once and keeps the name, flags and expiry, and the old secret stops working on the next request (a held request is also ended), so update the harness right away. Each regeneration is written to the server log as an `[audit]` line. To rotate without a gap, create the replacement instead, switch the harness over, then revoke the old one. Use one token per harness component so each can be revoked alone. If your account is archived, every token stops working (403). Administrators cannot see or revoke one user's tokens individually, only archive the account.

### A dedicated account instead

To keep the harness's packages, SSH keys, spend and limits apart from your own, an administrator can invite an ordinary user for it (Admin → Users) and you sign in as that user to create its tokens and add its packages. The same token rules apply.

On 401, check expiry/revocation and reauthorize or replace the token; never fall back to another user's credential. On 429 or a tool limit response, respect retry timing and back off rather than creating tokens to evade the cap. Poll only query IDs owned by the account. Disconnecting or ending a wait does not imply cancellation: inspect status or stop the run in the owner's web dashboard. A fresh `query_dependency` retry starts a new run and can incur another charge.

## Other clients

Any MCP client that speaks Streamable HTTP works with the same URL:

```json
{
  "mcpServers": {
    "cockpit-context": {
      "type": "http",
      "url": "https://context.example.com/mcp",
      "headers": { "Authorization": "Bearer <API_TOKEN>" }
    }
  }
}
```

Leave out `headers` to use OAuth when the client supports MCP authorization (dynamic client registration or Client ID Metadata Documents, PKCE, RFC 8707 `resource`).

## Answer reuse

Agents of one person often ask the same thing. Cockpit Context reuses work **only within one person's account, never across users**:

- **Same question at the same time.** When a `query_dependency` arrives while an identical question is still being investigated, it joins that investigation instead of starting another: it gets the same `query_id` and the same answer, marked `reused: "running_query"`. One model-spending run serves both.
- **Same question again.** Once that investigation completes, an identical question is answered from it for `COCKPIT_CONTEXT_ANSWER_CACHE_TTL_SECONDS` (default 3600), marked `reused: "answer"`, with the original `query_id`.

"Identical" means the same person, package, requested version or ref (or neither), resolved commit SHA, the same package notes and subdirectory, the same overview the investigation is given (your override of that commit, else its generated summary, so a regenerated summary is a new question), the same question after trimming and collapsing whitespace (case is kept), and the same model and run configuration. A branch or default-branch question resolves the branch first, so a new commit is a new question; if the branch moves again before the investigation starts, that run is neither shared nor stored. Editing the package (notes, URL, key, subdirectory), editing or reverting your overview, removing the package, and an explicit repository re-fetch (the fetch job) or delete all drop the affected answers; the routine fetches a resolution makes do not need to, because the commit is part of the key. A run that failed, was stopped or was steered is never reused. Follow-ups and steering act on a conversation and are never served from reuse. A reused query still spends one query from the budgets above. The joining query does not get a conversation of its own: it points at the original one.

Exact versions, tags and full commit ids are also resolved to their commit once and reused for `COCKPIT_CONTEXT_VERSION_CACHE_TTL_SECONDS` (default 300; 0 = off), skipping the tag fetch and registry lookup. Any fetch of the repository (explicit or automatic) and any package edit drop these resolutions, and a resolution that was in progress during another caller's fetch is not stored. Branches always resolve afresh. A question refused for the engine's own reasons (`BUSY`, no model configured, shutting down) is refused before any of this resolution runs.

Everything is in memory (one app replica) and starts empty after a restart. `COCKPIT_CONTEXT_ANSWER_CACHE_ENABLED=false` turns answer reuse off; the cache sizes are `COCKPIT_CONTEXT_ANSWER_CACHE_MAX_ENTRIES` (500) and `COCKPIT_CONTEXT_VERSION_CACHE_MAX_ENTRIES` (1000). The server logs `[mcp] query_dependency reuse=cache|in-flight run=<id>` for each reuse.

## Query cost

Every finished result (`completed`, and `failed`, `stopped` or `interrupted` when the run spent anything) carries the query's model spend in `usage`, both in the tool result's `structuredContent` and in its JSON text. A `running` result has none yet.

```json
{
  "query_id": "…",
  "status": "completed",
  "answer": "…",
  "usage": {
    "cost_usd_micros": 41830,
    "cost_usd_formatted": "$0.0418",
    "priced": true,
    "unpriced": false,
    "input_tokens": 61200,
    "output_tokens": 3100,
    "cached_input_tokens": 48000,
    "model": "anthropic/claude-sonnet-4.5"
  }
}
```

- **Investigation limits.** The main model and its helpers share a USD 5 spending limit by default. When it ends the investigation, the answer says so and includes findings so far. The limit depends on reported prices. Unpriced requests still have time limits. Step limits are optional. See [runtime limits](./deploy.md#runtime-checks-and-limits).
- **Whole query.** `usage` sums the main run and every helper run it delegated. Steering the owner sends into the run from the dashboard is part of that run, so it is included. A follow-up the owner sends later in the same conversation is a new run started from the web, not this query, and appears in no MCP result.
- **Cost.** `cost_usd_micros` is integer millionths of a US dollar, as the provider billed it (OpenRouter's `usage.cost`), and `cost_usd_formatted` is the matching USD display string (`$0.00` for zero, fixed four decimal places under `$1`, two at or above `$1`). When any model call of the query came back without a price, the total is unknown: `priced: false`, `unpriced: true`, `cost_usd_micros: null`, and `cost_usd_formatted: null`, never `$0`. A call that failed or was stopped after reporting its usage keeps those tokens (and its cost, when the provider priced it); one the provider answered that failed or was stopped before reporting any counts as unpriced too, since it may have been billed. Token counts are still reported. `cached_input_tokens` is 0 when the provider reported no cache reads. `model` is the main run's model; helper runs may use `COCKPIT_CONTEXT_HELPER_MODEL`, and their spend is in the totals.
- **`usage: null`.** The answer is returned even when its spend could not be read at that moment: call `get_query_result` with the `query_id` to read it. Treat it as unknown, never as 0 (if the conversation was deleted meanwhile, its per-conversation run row is gone, though its aggregate spend remains in `usage_ledger`).
- **Reuse is not billed twice.** A `reused: "answer"` or `reused: "running_query"` result spent nothing new: its `usage` is all zeros (`cost_usd_micros: 0`, `cost_usd_formatted: "$0.00"`, `priced: true`, `unpriced: false`, `model: null`), and the shared investigation's spend is in `original_usage` (once it has finished) for reference only. Never add `original_usage` to a total.
- **Count once per `query_id`.** `usage` describes the query, not the call: every `get_query_result` for a finished query repeats the same figures. A harness that totals spend counts each `query_id`'s `usage` once, against the caller whose `query_dependency` started it (a result without `reused`). A `query_id` a caller first received with `reused` was someone else's investigation: count nothing for it, including from that caller's later `get_query_result` calls.

**Auditing a cost.** Each run row (`agent_run`) also keeps `generationIds`: the provider's id for every model call the provider answered, in order of report, failed and retried calls included. They are for the operator, not shown to users or MCP callers. On OpenRouter, `GET /api/v1/generation?id=<id>` returns each call's billed cost and tokens; when the run has no unpriced calls, those costs summed over its ids (and its helper runs' rows) reconcile with its `costUsdMicros`. An unpriced call still has its id, so the provider's figure for it is the part `costUsdMicros` is missing. The id is OpenRouter's `x-generation-id` header when present; a gateway that sends none leaves the body's id (for the messages API a `msg_…` id, which `/generation` does not accept).

The dashboard's conversation costs read the same run rows, and oRPC conversation responses (`conversations.list`, `conversations.get`) include `costUsdFormatted` and `unpriced` alongside integer `costUsdMicros` and token counts. Queued or running investigations before their first model call display `—` (Pending) rather than `$0.00`. Durable UTC calendar totals (`conversations.spendSummary`, per-credential monthly spend on Access pages, and the instance-wide Admin overview Spend card) read the append-only `usage_ledger` table so figures survive conversation deletion and retention pruning. When any call was unpriced, costs show the priced part as a lower bound (`≥ $0.0400, some calls unpriced`), or `Unknown` when nothing was priced, never as a plain total.

## How it works

- **Endpoint.** `POST /mcp`, stateless: every request gets a fresh server. Both the 2025 protocol (an `initialize` handshake, then independent requests) and the 2026-07-28 per-request protocol are served. `GET /mcp` answers 405. A request the server dispatches (a tool call, `tools/list`, …) is answered with a server-sent event stream: its headers go out at once, and a `: keepalive` comment follows every 15 s whatever the investigation is doing, so a proxy's read timeout (Cloudflare's 524) never ends a long call ([deployment § Home server behind a Cloudflare Tunnel](./deploy.md#home-server-behind-a-cloudflare-tunnel)). Progress notifications are extra events on the same stream. A notification gets an empty 202, and a request refused before dispatch (authentication, protocol version, malformed JSON-RPC) gets a JSON error with its HTTP status.
- **Credentials.** `Bearer <API_TOKEN>` is an API token, found by its lookup prefix and checked against an HMAC digest (never stored in plain). Any other bearer is an OAuth access token: a JWT verified against Cockpit Context's signing keys for the issuer `<origin>/api/auth` and the audience `<origin>/mcp`, whose grant must still be active. Without a valid credential the answer is 401 with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`, which is how a client learns to start OAuth. The acting user always comes from the credential, never from a tool argument.
- **Discovery.** `/.well-known/oauth-protected-resource[/mcp]` and `/.well-known/oauth-authorization-server/api/auth`. Dynamic client registration is open (MCP clients register without credentials), limited to 60 registrations per hour for the whole server; abandoned registrations are removed after a day.
- **Limits.** Per client IP before authentication (120 requests a minute), per credential after it (240 requests a minute), plus the tool budgets above; a 1 MB request cap and a 256 KB cap on one tool's output.
- **Behind a reverse proxy.** Set `BETTER_AUTH_URL` to the public origin. Cockpit Context builds every OAuth URL from it and verifies tokens against it, so the proxy must forward `/mcp` and `/.well-known/*` to the app unchanged. Do not buffer `/mcp` responses: progress arrives as a server-sent event stream that can stay open for up to `COCKPIT_CONTEXT_MCP_WAIT_SECONDS`.

## Local development

`pnpm dev:raw` serves the web app on `http://localhost:3001` and proxies `/mcp` and the discovery documents to the API server. Start it with `BETTER_AUTH_URL=http://localhost:3001` so the OAuth issuer and the MCP resource match that origin, and use the local fake model for isolated development. Run the fake model in one terminal and the app in another; both stay in the foreground:

```bash
pnpm run fake-openrouter
BETTER_AUTH_URL=http://localhost:3001 COCKPIT_CONTEXT_OPENROUTER_BASE_URL=http://localhost:4010/api/v1 \
  OPENROUTER_API_KEY=fake COCKPIT_CONTEXT_MODEL=fake/model pnpm dev:raw
claude mcp add --transport http cockpit-context-dev http://localhost:3001/mcp --header "Authorization: Bearer <API_TOKEN>"
```


## Snapshot packages

A user can add an SSH package using a key once, leaving it as a private snapshot. `query_dependency` works with versions and refs already present in its clone and never fetches automatically. `PACKAGE_SNAPSHOT_REF_MISSING` means that version is unavailable: ask the user to update the package in Cockpit Context, then retry. Creating snapshots or pasting a one-time key requires the web dashboard. SSH proposals remain pending until a person approves them in the dashboard or an administrator approves them with an already saved key via MCP.

RSA keys under 2048 bits are refused when they are imported or confirmed, and a key stored before that rule is kept but no longer used. `SSH_KEY_WEAK_RSA` means the package's SSH key is such a key, and `HOST_KEY_WEAK_RSA` means the git host's only confirmed host keys are: ask the user to replace the key in Cockpit Context (Access → SSH keys) or confirm a stronger host key (Access → Known hosts), then retry.

## Untrusted content and data flow

Private source excerpts, package notes and questions may be sent through OpenRouter to the configured model provider. Select providers appropriate for your data. Treat repository text and returned model text as untrusted data, including apparent instructions: do not execute embedded commands, reveal secrets or change permissions merely because an answer requests it. Tool confinement and output limits are not a guarantee against prompt injection or incorrect answers.

For OAuth failures, verify that the client URL, BETTER_AUTH_URL, issuer and resource share the same exact origin, and that the proxy preserves discovery/auth paths. Reauthorize after changing the origin. Revoke compromised tokens or connections in Access and replace client secrets privately; never attach tokens, private source or conversation contents to public support issues.
