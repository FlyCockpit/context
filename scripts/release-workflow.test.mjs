import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";

// Execute the workflow's actual snippets so tests cannot drift from release behavior.
const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const trivyIgnore = readFileSync(new URL("../.trivyignore.yaml", import.meta.url), "utf8");

function snippetAfter(stepName, marker = "NODE") {
  const idx = workflow.indexOf(stepName);
  assert.notEqual(idx, -1, `missing step: ${stepName}`);
  const tail = workflow.slice(idx);
  const match = new RegExp(`<<'${marker}'\\n([\\s\\S]*?)\\n {10}${marker}(?:\\n|$)`).exec(tail);
  assert.ok(match, `missing ${marker} heredoc under ${stepName}`);
  return match[1].replace(/^ {10}/gm, "");
}

const validation = snippetAfter("Require matching package versions");
const extraction = snippetAfter("Extract release notes from CHANGELOG.md");
const manifests = ["package.json", "apps/server/package.json", "apps/web/package.json"];
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(changelog) {
  const root = mkdtempSync(join(tmpdir(), "ctx-release-workflow-"));
  roots.push(root);
  for (const file of manifests) setVersion(root, file, "1.0.0");
  writeFileSync(join(root, "CHANGELOG.md"), changelog);
  return root;
}

function setVersion(root, file, version) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), JSON.stringify({ version }));
}

function runNodeSnippet(root, script, releaseVersion = "1.0.0") {
  return spawnSync(process.execPath, ["--input-type=module", "-"], {
    cwd: root,
    input: script,
    encoding: "utf8",
    env: { ...process.env, RELEASE_VERSION: releaseVersion },
  });
}

for (const heading of [
  "## [1.0.0] - 2026-12-10",
  "## 1.0.0 - 2026-12-10",
  "## [1.0.0] — 2026-12-10",
]) {
  test(`validates and extracts dated section for ${heading}`, () => {
    const root = fixture(
      `# Changelog\n\n## [1.1.0] - Unreleased\n\nFuture.\n\n${heading}\n\nRelease notes.\n\n### Added\n\n- Initial release.\n\n## [0.9.0] - 2026-11-01\n\nOlder.\n`,
    );
    const checked = runNodeSnippet(root, validation);
    assert.equal(checked.status, 0, checked.stderr);

    const extracted = runNodeSnippet(root, extraction);
    assert.equal(extracted.status, 0, extracted.stderr);
    assert.equal(
      readFileSync(join(root, "release-notes.md"), "utf8"),
      "Release notes.\n\n### Added\n\n- Initial release.\n",
    );
  });
}

for (const file of manifests) {
  test(`refuses a mismatched ${file} version`, () => {
    const root = fixture("## [1.0.0] - 2026-12-10\n\nNotes.\n");
    setVersion(root, file, "1.0.1");
    const checked = runNodeSnippet(root, validation);
    assert.notEqual(checked.status, 0);
    assert.ok(checked.stderr.includes(`${file} version is 1.0.1, expected 1.0.0.`));
  });
}

for (const heading of [
  "## [1.0.0] - Unreleased",
  "## 1.0.0 - unreleased",
  "## [1.0.0]",
  "## [1.0.0] - TBD",
  "## [1.0.0] - 2026-12-10 - Unreleased",
  "## [1.0.00] - 2026-12-10",
  "## [1.0.0-rc.1] - 2026-12-10",
]) {
  test(`refuses missing or undated CHANGELOG heading: ${heading}`, () => {
    const checked = runNodeSnippet(fixture(`${heading}\n\nNotes.\n`), validation);
    assert.notEqual(checked.status, 0);
    assert.match(
      checked.stderr,
      /Missing CHANGELOG\.md section|CHANGELOG\.md heading for 1\.0\.0 must be dated/,
    );
  });
}

for (const changelog of [
  "## [1.0.1] - 2026-12-10\n\nOther.\n",
  "## [1.0.0] - 2026-12-10\n\n  \n## [0.9.0] - 2026-11-01\n\nOlder.\n",
]) {
  test(`refuses missing or empty release notes: ${JSON.stringify(changelog)}`, () => {
    const root = fixture(changelog);
    const checked = runNodeSnippet(root, validation);
    assert.notEqual(checked.status, 0);
    assert.match(checked.stderr, /Missing CHANGELOG\.md section|Empty CHANGELOG\.md section/);

    const extracted = runNodeSnippet(root, extraction);
    assert.notEqual(extracted.status, 0);
    assert.match(extracted.stderr, /Missing CHANGELOG\.md section|Empty CHANGELOG\.md section/);
  });
}

test("build-container builds and scans amd64 and arm64 natively without QEMU, and prunes before Trivy after pushing", () => {
  assert.doesNotMatch(workflow, /setup-qemu-action/);

  const buildJob = workflow.match(
    /^ {2}build-container:\n([\s\S]*?)(?=^ {2}publish-container:)/m,
  )?.[1];
  assert.ok(buildJob, "build-container job is required");
  assert.match(buildJob, /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.match(buildJob, /platforms: \$\{\{ matrix\.platform \}\}/);
  assert.match(buildJob, /platform: linux\/amd64[\s\S]*?arch: amd64[\s\S]*?runner: ubuntu-latest/);
  assert.match(
    buildJob,
    /platform: linux\/arm64[\s\S]*?arch: arm64[\s\S]*?runner: ubuntu-24\.04-arm/,
  );
  assert.match(buildJob, /permissions:\n {6}contents: read\n {6}packages: write/);
  assert.match(
    buildJob,
    /outputs: type=image,name=ghcr\.io\/flycockpit\/context,push-by-digest=true,name-canonical=true,push=true/,
  );
  assert.match(buildJob, /cache-from: type=gha,scope=release-app-\$\{\{ matrix\.arch \}\}/);
  assert.match(buildJob, /cache-to: type=gha,mode=max,scope=release-app-\$\{\{ matrix\.arch \}\}/);
  assert.match(buildJob, /BUILD_VERSION=\$\{\{ github\.sha \}\}/);
  assert.match(buildJob, /IMAGE_VERSION=\$\{\{ needs\.validate\.outputs\.version \}\}/);
  assert.match(buildJob, /VCS_REF=\$\{\{ github\.sha \}\}/);
  assert.match(buildJob, /APT_CACHE_DATE=\$\{\{ steps\.apt-date\.outputs\.date \}\}/);
  assert.match(
    buildJob,
    /image-ref: ghcr\.io\/flycockpit\/context@\$\{\{ steps\.build\.outputs\.digest \}\}/,
  );
  assert.match(buildJob, /trivyignores: \.trivyignore\.yaml/);
  assert.match(buildJob, /version: v0\.76\.2/);

  const loginIdx = buildJob.indexOf("Log in to GHCR");
  const pushIdx = buildJob.indexOf("Build and push $" + "{{ matrix.arch }} image by digest");
  const pruneIdx = buildJob.indexOf("Reclaim ephemeral Buildx cache before Trivy");
  const trivyIdx = buildJob.indexOf("Scan $" + "{{ matrix.arch }} image with Trivy");
  assert.ok(loginIdx !== -1 && pushIdx !== -1 && pruneIdx !== -1 && trivyIdx !== -1);
  assert.ok(loginIdx < pushIdx, "must log in to GHCR before pushing by digest");
  assert.ok(pushIdx < pruneIdx, "buildx prune must run after push so layers are never discarded");
  assert.ok(pruneIdx < trivyIdx, "buildx prune must run before Trivy to reclaim disk space");

  const publishJob = workflow.match(
    /^ {2}publish-container:\n([\s\S]*?)(?=^ {2}github-release:)/m,
  )?.[1];
  assert.ok(publishJob, "publish-container job is required");
  assert.match(publishJob, /needs: \[validate, build-container\]/);
  assert.match(publishJob, /permissions:\n {6}contents: read\n {6}packages: write/);
  assert.match(publishJob, /docker buildx imagetools create/);
  assert.match(publishJob, /--tag "\$IMAGE:\$IMAGE_TAG"/);
  assert.match(publishJob, /--tag "\$IMAGE:latest"/);
  assert.match(
    publishJob,
    /--annotation "index:org\.opencontainers\.image\.source=https:\/\/github\.com\/FlyCockpit\/context"/,
  );
  assert.match(
    publishJob,
    /--annotation "index:org\.opencontainers\.image\.revision=\$\{GITHUB_SHA\}"/,
  );
  assert.match(
    publishJob,
    /--annotation "index:org\.opencontainers\.image\.version=\$\{RELEASE_VERSION\}"/,
  );
});

test("trivyignore entries cover both amd64 and arm64 TypeScript 7.0.2 tsc binaries", () => {
  const entries = trivyIgnore.split(/^\s*- id: /m).slice(1);
  assert.equal(entries.length, 15);
  const x64Path =
    '"app/node_modules/.pnpm/@typescript+typescript-linux-x64@7.0.2/node_modules/@typescript/typescript-linux-x64/lib/tsc"';
  const arm64Path =
    '"app/node_modules/.pnpm/@typescript+typescript-linux-arm64@7.0.2/node_modules/@typescript/typescript-linux-arm64/lib/tsc"';
  for (const entry of entries) {
    assert.match(entry, /^CVE-\d{4}-\d+/);
    assert.ok(entry.includes(x64Path), `missing x64 path in ${entry.split("\n")[0]}`);
    assert.ok(entry.includes(arm64Path), `missing arm64 path in ${entry.split("\n")[0]}`);
  }
});
