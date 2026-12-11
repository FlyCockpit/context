# Contributing to Cockpit Context

Please open an issue to discuss larger changes before starting. Everyone participating is expected to follow the [Code of Conduct](./CODE_OF_CONDUCT.md). Report security issues privately as described in [SECURITY.md](./SECURITY.md).

## License

Cockpit Context is MIT licensed (see [LICENSE](./LICENSE)). By submitting a contribution you agree to license it under the same MIT terms. There is no separate contributor agreement or DCO sign-off requirement. Preserve third-party attribution and include notices for any newly distributed material.

## Setup and checks

Use Node.js 26.13.1 and the pinned pnpm 12 installer. Follow [development setup](./docs/development.md) and [AGENTS.md](./AGENTS.md). Use disposable development credentials and local services. Unit tests mock database and import-time IO; never point tests at a real shared database.

Keep changes focused and explain the problem, resulting behavior and checks run. Run `pnpm verify:fast` before handing back a change; full `pnpm verify` runs in CI/release. If a required check cannot run, say why and provide the relevant output with secrets/private content removed. Do not bypass hooks or weaken checks.

Read [product boundaries](./docs/product.md) and the [access matrix](./docs/access-matrix.md) before changing permissions, procedures or models. Schema changes include reviewed [migrations and fixtures](./docs/schema-changes-recipe.md); merged migration files are immutable. UI strings use `t()`. New env vars require schema plus manifest and `pnpm env:sync`. Public page changes update discovery paths and sitemap. Edit AGENTS directly and regenerate mirrors with `pnpm sync:agent-docs`.

## Releases

Maintainers publish with one manual Release workflow run from `main`. Match the root, server, and web package versions and give that version a dated, nonempty CHANGELOG section.

```sh
gh workflow run release.yml -R FlyCockpit/context --ref main -f version=vX.Y.Z
```

The workflow runs the Node and audit checks, builds and scans both architectures, and attests the multi-arch index by digest. It verifies a hidden GitHub draft with a `container-image.txt` asset pinned to that digest. Publishing the draft creates the Git tag. GHCR version and `latest` aliases follow from the same verified digest. GitHub Attestations holds the signature, which the documented `gh attestation verify` command retrieves.

Use **Re-run failed jobs** on the original run after a failure. Before publication, a retry can replace an unfinished draft for that version. If GitHub refuses to create the tag for an old workflow revision after `main` has moved, dispatch from current `main` with the matching package versions and notes.

After publication, the version's Git tag and the published asset identify the verified image. You can dispatch the same version from current `main` to finish pending GHCR alias updates, even after the original run expires. Recovery leaves a newer `latest` in place.

`dry_run=true` is available for optional validation. It runs the Node checks and both local image builds and scans with read-only permissions. It accepts a matching Unreleased CHANGELOG section or an already-released version. GitHub Actions caches may be updated.

## Issues and pull requests

Include reproduction steps, expected behavior and version/commit for bugs. For features explain the problem, alternatives and access/privacy implications. Use the PR checklist and link related issues. Do not include private dependency source, prompts/answers, SSH keys, API tokens, filled env files or personal data in public reports.
