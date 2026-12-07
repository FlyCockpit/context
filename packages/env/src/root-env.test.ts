import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRootDotenv } from "./root-env";

const tempDirs: string[] = [];

function createRepoFixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-root-env-"));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
  for (const [relPath, contents] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, contents);
  }
  return dir;
}

const originalEnv = {
  VITE_APP_NAME: process.env.VITE_APP_NAME,
  VITE_SERVER_URL: process.env.VITE_SERVER_URL,
  NODE_ENV: process.env.NODE_ENV,
  BRAND_FROM_SHELL: process.env.BRAND_FROM_SHELL,
};

function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  restoreEnv();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadRootDotenv — apps/web/.env* VITE_APP_NAME fallback", () => {
  it("reads only VITE_APP_NAME from apps/web/.env when unset in process.env and root .env", () => {
    delete process.env.VITE_APP_NAME;
    delete process.env.VITE_SERVER_URL;
    process.env.NODE_ENV = "development";

    const root = createRepoFixture({
      ".env": "FOO_TEST_ROOT=1\n",
      "apps/web/.env": 'VITE_APP_NAME="Acme Context"\nVITE_SERVER_URL=https://ignored.example\n',
    });

    loadRootDotenv({ root });
    expect(process.env.VITE_APP_NAME).toBe("Acme Context");
    expect(process.env.VITE_SERVER_URL).toBeUndefined();
    delete process.env.FOO_TEST_ROOT;
  });

  it("follows Vite's .env* precedence in every mode (.env < .env.local < .env.<mode> < .env.<mode>.local)", () => {
    delete process.env.VITE_APP_NAME;
    process.env.NODE_ENV = "development";

    const devRoot = createRepoFixture({
      "apps/web/.env": "VITE_APP_NAME=Base\n",
      "apps/web/.env.local": "VITE_APP_NAME=Local\n",
      "apps/web/.env.development": "VITE_APP_NAME=Dev\n",
      "apps/web/.env.development.local": "VITE_APP_NAME=DevLocal\n",
    });

    loadRootDotenv({ root: devRoot });
    expect(process.env.VITE_APP_NAME).toBe("DevLocal");

    delete process.env.VITE_APP_NAME;
    process.env.NODE_ENV = "test";
    const testLocalWins = createRepoFixture({
      "apps/web/.env": "VITE_APP_NAME=Base\n",
      "apps/web/.env.local": "VITE_APP_NAME=LocalInTest\n",
    });
    loadRootDotenv({ root: testLocalWins });
    expect(process.env.VITE_APP_NAME).toBe("LocalInTest");

    delete process.env.VITE_APP_NAME;
    const testModeWins = createRepoFixture({
      "apps/web/.env": "VITE_APP_NAME=Base\n",
      "apps/web/.env.local": "VITE_APP_NAME=LocalInTest\n",
      "apps/web/.env.test": "VITE_APP_NAME=TestMode\n",
    });
    loadRootDotenv({ root: testModeWins });
    expect(process.env.VITE_APP_NAME).toBe("TestMode");

    delete process.env.VITE_APP_NAME;
    const testLocalModeWins = createRepoFixture({
      "apps/web/.env": "VITE_APP_NAME=Base\n",
      "apps/web/.env.local": "VITE_APP_NAME=LocalInTest\n",
      "apps/web/.env.test": "VITE_APP_NAME=TestMode\n",
      "apps/web/.env.test.local": "VITE_APP_NAME=TestLocalMode\n",
    });
    loadRootDotenv({ root: testLocalModeWins });
    expect(process.env.VITE_APP_NAME).toBe("TestLocalMode");
  });

  it("expands cross-file references, nested defaults, shell overrides, and escaped dollar signs without leaking helper vars", () => {
    delete process.env.VITE_APP_NAME;
    process.env.NODE_ENV = "development";
    process.env.BRAND_FROM_SHELL = "ShellBrand";

    const crossFileRoot = createRepoFixture({
      "apps/web/.env": "BRAND=Acme\nBRAND_FROM_SHELL=IgnoredFileBrand\n",
      "apps/web/.env.local":
        'VITE_APP_NAME="${BRAND} ${BRAND_FROM_SHELL} ${MISSING:-${ALSO_MISSING:-Context}} \\$5"\n',
    });
    loadRootDotenv({ root: crossFileRoot });
    expect(process.env.VITE_APP_NAME).toBe("Acme ShellBrand Context $5");
    expect(process.env.BRAND).toBeUndefined();

    delete process.env.VITE_APP_NAME;
    const operatorRoot = createRepoFixture({
      "apps/web/.env": [
        "EMPTY=",
        "NONEMPTY=Real",
        'VITE_APP_NAME="${EMPTY-A}|${EMPTY:-B}|${UNSET-C}|${UNSET:-D}|${EMPTY+E}|${EMPTY:+F}|${UNSET+G}|${UNSET:+H}|${NONEMPTY+I}|${NONEMPTY:+J}"',
      ].join("\n"),
    });
    loadRootDotenv({ root: operatorRoot });
    expect(process.env.VITE_APP_NAME).toBe("A|B|C|D|||||I|J");

    delete process.env.VITE_APP_NAME;
    const orderRoot = createRepoFixture({
      "apps/web/.env": [
        "BEFORE=Acme",
        'VITE_APP_NAME="${BEFORE} ${AFTER:-Default} Context"',
        "AFTER=Late",
      ].join("\n"),
    });
    loadRootDotenv({ root: orderRoot });
    expect(process.env.VITE_APP_NAME).toBe("Acme Default Context");
    expect(process.env.BEFORE).toBeUndefined();
    expect(process.env.AFTER).toBeUndefined();

    delete process.env.VITE_APP_NAME;
    const selfRefRoot = createRepoFixture({
      "apps/web/.env": 'VITE_APP_NAME="${VITE_APP_NAME:-Acme} Context"\n',
    });
    loadRootDotenv({ root: selfRefRoot });
    expect(process.env.VITE_APP_NAME).toBe("Acme Context");

    delete process.env.VITE_APP_NAME;
    const cycleRoot = createRepoFixture({
      "apps/web/.env": 'A=$B\nB=$A\nVITE_APP_NAME="${A:-Safe Fallback}"\n',
    });
    loadRootDotenv({ root: cycleRoot });
    expect(process.env.VITE_APP_NAME).toBe("Safe Fallback");
    expect(process.env.A).toBeUndefined();
    expect(process.env.B).toBeUndefined();
  });

  it("never overrides an already-set process.env or root .env VITE_APP_NAME and honors includeWebAppName: false", () => {
    process.env.NODE_ENV = "development";
    process.env.VITE_APP_NAME = "FromShell";
    const root = createRepoFixture({
      "apps/web/.env": "VITE_APP_NAME=FromWeb\n",
    });
    loadRootDotenv({ root });
    expect(process.env.VITE_APP_NAME).toBe("FromShell");

    delete process.env.VITE_APP_NAME;
    const rootWins = createRepoFixture({
      ".env": "VITE_APP_NAME=FromRoot\n",
      "apps/web/.env": "VITE_APP_NAME=FromWeb\n",
    });
    loadRootDotenv({ root: rootWins });
    expect(process.env.VITE_APP_NAME).toBe("FromRoot");

    delete process.env.VITE_APP_NAME;
    loadRootDotenv({ root, includeWebAppName: false });
    expect(process.env.VITE_APP_NAME).toBeUndefined();
  });
});
