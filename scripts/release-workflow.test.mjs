import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// Execute the workflow's actual snippets so tests cannot drift from release behavior.
const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const releaseScript = fileURLToPath(new URL("../scripts/release-workflow.sh", import.meta.url));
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

function runNodeSnippet(root, script, { releaseVersion = "1.0.0", dryRun = "false" } = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "-"], {
    cwd: root,
    input: script,
    encoding: "utf8",
    env: { ...process.env, RELEASE_VERSION: releaseVersion, DRY_RUN: dryRun },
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
    /^ {2}build-container:\n([\s\S]*?)(?=^ {2}# Dry-run mirror of build-container)/m,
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
});

test("the staged multi-arch index is pushed by digest and attested before publication", () => {
  const stage = jobs().get("stage-container");
  const publish = jobs().get("publish-release");
  assert.match(stage, /needs: \[validate, build-container\]/);
  assert.match(stage, /docker buildx imagetools create --dry-run/);
  assert.match(stage, /docker buildx imagetools create --tag "\$IMAGE@\$digest"/);
  assert.match(stage, /for arch in amd64 arm64/);
  assert.match(stage, /push-to-registry: false/);
  assert.match(stage, /subject-digest: \$\{\{ steps\.index\.outputs\.digest \}\}/);
  assert.equal([...stage.matchAll(/uses: actions\/attest-build-provenance@/g)].length, 2);
  assert.equal([...stage.matchAll(/continue-on-error: true/g)].length, 1);
  assert.match(stage, /steps\.attest\.outcome == 'failure'/);
  assert.match(publish, /needs: \[validate, node-checks, stage-container\]/);
  const gate = publish
    .match(/if: >-\n([\s\S]+?)\n {4}runs-on:/)?.[1]
    .replace(/\s+/g, " ")
    .trim();
  assert.equal(
    gate,
    [
      "${{ !cancelled() && !inputs.dry_run && needs.validate.result == 'success'",
      "&& ((needs.node-checks.result == 'success' && needs.stage-container.result == 'success')",
      "|| (needs.validate.outputs.published == 'true' && needs.node-checks.result == 'skipped'",
      "&& needs.stage-container.result == 'skipped')) }}",
    ].join(" "),
  );
  assert.match(
    jobs().get("validate"),
    /Check whether the release is new or resuming[\s\S]*Require matching package versions and dated CHANGELOG notes\n {8}if: \$\{\{ steps\.state\.outputs\.published != 'true' \}\}/,
  );
  assert.match(
    jobs().get("node-checks"),
    /if: \$\{\{ needs\.validate\.outputs\.published != 'true' \}\}/,
  );
  assert.match(publish, /STAGED_DIGEST: \$\{\{ needs\.stage-container\.outputs\.digest \}\}/);
  assert.match(publish, /run: bash scripts\/release-workflow\.sh publish/);
});

test("a dry run accepts an unreleased CHANGELOG heading but keeps every other check", () => {
  const dry = { dryRun: "true" };
  for (const heading of ["## [1.0.0] - Unreleased", "## [1.0.0] - 2026-12-10"]) {
    const checked = runNodeSnippet(fixture(`${heading}\n\nNotes.\n`), validation, dry);
    assert.equal(checked.status, 0, checked.stderr);
  }

  const missing = runNodeSnippet(fixture("## [1.0.1] - Unreleased\n\nNotes.\n"), validation, dry);
  assert.match(missing.stderr, /Missing CHANGELOG\.md section/);
  const empty = runNodeSnippet(fixture("## [1.0.0] - Unreleased\n\n"), validation, dry);
  assert.match(empty.stderr, /Empty CHANGELOG\.md section/);
  const root = fixture("## [1.0.0] - Unreleased\n\nNotes.\n");
  setVersion(root, "package.json", "1.0.1");
  const mismatched = runNodeSnippet(root, validation, dry);
  assert.match(mismatched.stderr, /package\.json version is 1\.0\.1, expected 1\.0\.0/);
});

function jobs() {
  const body = workflow.slice(workflow.indexOf("\njobs:\n") + "\njobs:\n".length);
  // Comment lines between jobs belong to the next job, not the previous one.
  const matches = body.replace(/^ {2}#.*\n/gm, "").split(/^ {2}(?=[A-Za-z_][\w-]*:)/m);
  return new Map(matches.filter(Boolean).map((job) => [job.slice(0, job.indexOf(":")), job]));
}

test("dry_run defaults to false and its runs queue separately from real releases", () => {
  assert.match(workflow, /dry_run:\n(?: {8}.*\n)*? {8}default: false\n {8}type: boolean/);
  assert.match(workflow, /group: release\$\{\{ inputs\.dry_run && '-dry-run' \|\| '' \}\}/);
});

test("no job that can publish runs in a dry run", () => {
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m);
  const all = jobs();
  assert.deepEqual(
    [...all.keys()],
    [
      "validate",
      "node-checks",
      "build-container",
      "build-container-dry-run",
      "stage-container",
      "publish-release",
    ],
  );
  for (const [name, job] of all) {
    const realOnly = /^ {4}if: (?:>-\n {6})?\$\{\{ (?:!cancelled\(\) && )?!inputs\.dry_run\b/m.test(
      job,
    );
    assert.equal(
      realOnly,
      ["build-container", "stage-container", "publish-release"].includes(name),
      name,
    );
    if (realOnly) continue;
    if (name === "validate") {
      assert.match(
        job,
        /name: Check whether the release is new or resuming\n {8}id: state\n {8}if: \$\{\{ !inputs\.dry_run \}\}/,
      );
    }
    assert.doesNotMatch(
      job,
      /: write\b|docker login|push=true|push: true|push-by-digest|imagetools|gh release (?!view)|cache-to|upload-artifact|attest|secrets\./,
      name,
    );
  }
});

test("the dry-run image build matches the release build except for where the image goes", () => {
  const all = jobs();
  const real = all.get("build-container");
  const dry = all.get("build-container-dry-run");
  assert.match(dry, /^ {4}if: \$\{\{ inputs\.dry_run \}\}$/m);
  assert.match(dry, /permissions:\n {6}contents: read\n {4}strategy:/);
  assert.match(dry, / {10}push: false\n {10}load: true\n/);
  assert.match(
    dry,
    /uses: docker\/build-push-action@\S+.*\n {8}env:\n(?: {10}#.*\n)* {10}DOCKER_BUILD_RECORD_UPLOAD: false\n {8}with:\n/,
  );
  const actions = (job) =>
    [...job.matchAll(/uses: (\S+)/g)]
      .map((match) => match[1])
      .filter((name) => !/upload-artifact/.test(name));
  assert.deepEqual(actions(dry), actions(real));
  const shared = (job) =>
    [
      /^ {4}needs: .*$/m,
      /^ {4}runs-on: .*$/m,
      /^ {4}strategy:\n[\s\S]*?(?=^ {4}steps:)/m,
      /^ {10}context: [\s\S]*? {10}platforms: .*$/m,
      /^ {10}labels: [\s\S]*? {10}cache-from: .*$/m,
      /^ {10}provenance: .*$/m,
      /^ {10}severity: [\s\S]*? {10}version: .*$/m,
    ].map((part) => {
      const found = part.exec(job)?.[0];
      assert.ok(found, `missing ${part}`);
      return found;
    });
  assert.deepEqual(shared(dry), shared(real));
  assert.match(dry, /image-ref: context-dry-run-\$\{\{ matrix\.arch \}\}:\$\{\{ github\.sha \}\}/);
  assert.match(dry, /tags: context-dry-run-\$\{\{ matrix\.arch \}\}:\$\{\{ github\.sha \}\}/);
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

const commit = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const foreignDigest = `sha256:${"c".repeat(64)}`;
const image = "ghcr.io/flycockpit/context";

// Run the release helper against a persistent GitHub/GHCR fixture. A lost
// response still commits state, just as it can at either remote service.
function fixtureClient() {
  const client = basename(process.argv[1]);
  const args = process.argv.slice(2);
  const db = JSON.parse(readFileSync("state.json", "utf8"));
  const save = () => writeFileSync("state.json", JSON.stringify(db));
  const json = (value) => console.log(JSON.stringify(value));
  const release = db.releases.find((item) => item.tag_name === "v1.0.0");
  if (client === "git") {
    assert.deepEqual(args, ["ls-remote", "origin", "refs/tags/v1.0.0", "refs/tags/v1.0.0^{}"]);
    if (db.refOffline || (db.lateRefOffline && release?.assets.length)) process.exit(1);
    if (db.ref) console.log(`${db.ref}\trefs/tags/v1.0.0`);
  } else if (client === "docker") {
    const [buildx, imagetools, command, refOrTag, refOrFormat, source] = args;
    assert.equal(buildx, "buildx");
    assert.equal(imagetools, "imagetools");
    if (command === "inspect") {
      if (db.registryOffline || (db.lateRegistryOffline && release?.assets.length)) process.exit(1);
      if (refOrTag === "--raw") {
        assert.equal(refOrFormat, db.asset.trim());
        json({ annotations: { "org.opencontainers.image.version": db.imageVersion || "1.0.0" } });
        return;
      }
      const existing = db.aliases[refOrTag];
      if (existing) console.log(existing);
      else {
        console.error(`ERROR: ${refOrTag}: not found`);
        process.exit(1);
      }
    } else {
      assert.equal(command, "create");
      assert.equal(refOrTag, "--tag");
      assert.ok(release && !release.draft, "alias write precedes GitHub publication");
      assert.equal(db.ref, release.target_commitish, "alias write precedes tag confirmation");
      db.events.push(refOrFormat);
      db.aliases[refOrFormat] = source.split("@")[1];
      save();
      if (db.loseAliasResponse === refOrFormat) process.exit(1);
    }
  } else if (client === "gh") {
    if (args[0] === "attestation") {
      assert.equal(args[1], "verify");
      assert.equal(args[args.indexOf("--source-digest") + 1], db.ref || process.env.GITHUB_SHA);
      db.verifications++;
      save();
      if (db.noProvenance) process.exit(1);
    } else if (args.includes("--slurp")) {
      if (db.apiOffline) process.exit(1);
      json([db.releases]);
    } else if (args[1] === "repos/FlyCockpit/context/releases/latest") {
      json(db.releases.find((item) => item.id === db.latest));
    } else if (args[1]?.includes("/releases/assets/")) {
      assert.ok(args.includes("Accept: application/octet-stream"));
      process.stdout.write(db.badAsset || db.asset);
    } else if (args[1] === "--method") {
      const [, , method, endpoint] = args;
      if (method === "DELETE") {
        assert.ok(release?.draft, "public release deletion");
        db.events.push("discard draft");
        db.releases = db.releases.filter((item) => item.id !== release.id);
      } else if (method === "POST" && endpoint.endsWith("/releases")) {
        assert.ok(args.includes("draft=true"));
        assert.ok(args.includes(`target_commitish=${process.env.GITHUB_SHA}`));
        assert.ok(args.includes("body=@release-notes.md"));
        db.events.push("draft");
        db.releases.push({
          id: 42,
          tag_name: "v1.0.0",
          draft: true,
          prerelease: false,
          target_commitish: process.env.GITHUB_SHA,
          assets: [],
        });
        console.log(42);
      } else if (method === "POST") {
        assert.ok(endpoint.includes(`/releases/${release.id}/assets?name=container-image.txt`));
        assert.ok(release.draft, "asset upload targets public release");
        if (db.failUpload) process.exit(1);
        db.events.push("upload");
        db.asset = readFileSync(args.at(-1), "utf8");
        release.assets = [{ id: 17, name: "container-image.txt", state: "uploaded" }];
      } else if (method === "PATCH") {
        assert.equal(endpoint, `repos/FlyCockpit/context/releases/${release.id}`);
        assert.ok(release.draft && release.assets.length === 1);
        assert.ok(args.includes("draft=false") && args.includes("make_latest=true"));
        db.events.push("publish");
        release.draft = false;
        db.ref = release.target_commitish;
        db.latest = release.id;
      } else {
        assert.fail(`unexpected GitHub method ${method}`);
      }
      save();
      if (method === "PATCH" && db.losePublishResponse) process.exit(1);
    } else {
      assert.ok(args[1]?.endsWith(`/releases/${release.id}`));
      json(release);
    }
  } else {
    assert.fail(`unexpected test client ${client}`);
  }
}

function releaseFixture(settings = {}) {
  const root = fixture("## [1.0.0] - 2026-12-10\n\nNotes.\n");
  const bin = join(root, "bin");
  const path = join(root, "state.json");
  const output = join(root, "output");
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const write = (state) => writeFileSync(path, JSON.stringify(state));
  mkdirSync(bin);
  writeFileSync(join(root, "release-notes.md"), "Notes.\n");
  writeFileSync(output, "");
  writeFileSync(
    join(bin, "fake.mjs"),
    [
      "#!/usr/bin/env node",
      "import assert from 'node:assert/strict';",
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { basename } from 'node:path';",
      `(${fixtureClient.toString()})();`,
    ].join("\n"),
    { mode: 0o755 },
  );
  for (const name of ["gh", "git", "docker"]) symlinkSync("fake.mjs", join(bin, name));
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  write({ events: [], releases: [], aliases: {}, verifications: 0, ...settings });
  return {
    read,
    set: (state) => write({ ...read(), ...state }),
    output: () => readFileSync(output, "utf8"),
    run: (command = "publish", stagedDigest = digest, sha = commit) =>
      spawnSync("bash", [releaseScript, command], {
        cwd: root,
        encoding: "utf8",
        env: {
          PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "FlyCockpit/context",
          GITHUB_SHA: sha,
          RELEASE_TAG: "v1.0.0",
          RELEASE_VERSION: "1.0.0",
          STAGED_DIGEST: stagedDigest,
        },
      }),
  };
}

test("publishes the checked draft before either GHCR alias and pins both to the staged index", () => {
  const remote = releaseFixture();
  const checked = remote.run("check");
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(remote.output(), "");

  const published = remote.run();
  assert.equal(published.status, 0, published.stderr);
  assert.deepEqual(remote.read().events, [
    "draft",
    "upload",
    "publish",
    `${image}:1.0.0`,
    `${image}:latest`,
  ]);
  assert.deepEqual(remote.read().aliases, {
    [`${image}:1.0.0`]: digest,
    [`${image}:latest`]: digest,
  });
});

test("an upload failure leaves a hidden draft, which the same version can retry", () => {
  const remote = releaseFixture({ failUpload: true });
  assert.equal(remote.run().status, 1);
  assert.deepEqual(remote.read().events, ["draft"]);
  assert.equal(remote.read().releases[0].draft, true);
  assert.equal(remote.read().ref, undefined);
  remote.set({ failUpload: false });
  const retried = remote.run();
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(remote.read().events.slice(0, 5), [
    "draft",
    "discard draft",
    "draft",
    "upload",
    "publish",
  ]);
});

test("fresh main recovers lost publish and alias responses from the original tag and public asset", () => {
  const remote = releaseFixture({ losePublishResponse: true });
  const newerMain = "d".repeat(40);
  assert.equal(remote.run().status, 1);
  assert.deepEqual(remote.read().events, ["draft", "upload", "publish"]);
  assert.equal(remote.read().ref, commit);
  const checked = remote.run("check", "", newerMain);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(remote.output(), /^published=true$/m);

  remote.set({ ref: newerMain });
  assert.notEqual(remote.run("publish", "", newerMain).status, 0);
  remote.set({ ref: commit, imageVersion: "1.1.0" });
  assert.notEqual(remote.run("publish", "", newerMain).status, 0);
  assert.deepEqual(remote.read().aliases, {});

  const conflictingAliases = { [`${image}:1.0.0`]: foreignDigest };
  remote.set({ imageVersion: "1.0.0", aliases: conflictingAliases });
  assert.notEqual(remote.run("publish", "", newerMain).status, 0);
  assert.deepEqual(remote.read().aliases, conflictingAliases);

  remote.set({ aliases: {}, loseAliasResponse: `${image}:1.0.0` });
  assert.equal(remote.run("publish", "", newerMain).status, 1);
  assert.deepEqual(remote.read().aliases, { [`${image}:1.0.0`]: digest });

  remote.set({ loseAliasResponse: `${image}:latest` });
  assert.equal(remote.run("publish", "", newerMain).status, 1);
  const retried = remote.run("publish", foreignDigest, newerMain);
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(remote.read().events, [
    "draft",
    "upload",
    "publish",
    `${image}:1.0.0`,
    `${image}:latest`,
  ]);
});

test("conflicts and failed checks leave all public release state untouched", () => {
  for (const settings of [
    { ref: commit },
    { refOffline: true },
    { apiOffline: true },
    { registryOffline: true },
    { aliases: { [`${image}:1.0.0`]: foreignDigest } },
    { noProvenance: true },
    { lateRefOffline: true },
    { lateRegistryOffline: true },
    { badAsset: `${image}@${foreignDigest}` },
  ]) {
    const remote = releaseFixture(settings);
    assert.notEqual(remote.run().status, 0, JSON.stringify(settings));
    assert.equal(remote.read().events.includes("publish"), false);
    assert.deepEqual(remote.read().aliases, settings.aliases ?? {});
    if (settings.noProvenance) assert.equal(remote.read().verifications, 3);
  }
});

test("a newer stable release blocks an older draft and an older retry leaves latest alone", () => {
  const newer = { id: 50, tag_name: "v1.10.0", draft: false, prerelease: false };
  const draft = { id: 40, tag_name: "v1.0.0", draft: true, prerelease: false };
  const remote = releaseFixture({ releases: [draft, newer], latest: newer.id });
  const stale = remote.run();
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /v1\.10\.0 is already published/);
  assert.deepEqual(remote.read().events, []);
  assert.deepEqual(remote.read().releases, [draft, newer]);

  const first = releaseFixture({ losePublishResponse: true });
  assert.equal(first.run().status, 1);
  first.set({
    releases: [...first.read().releases, newer],
    latest: newer.id,
    aliases: { [`${image}:latest`]: foreignDigest },
  });
  const resumed = first.run("publish", "", "d".repeat(40));
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(first.read().aliases, {
    [`${image}:1.0.0`]: digest,
    [`${image}:latest`]: foreignDigest,
  });
});
