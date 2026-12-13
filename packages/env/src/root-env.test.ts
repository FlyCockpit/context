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

  it("reads the app name literally from the web env files", () => {
    delete process.env.VITE_APP_NAME;
    const literalName = `\${BRAND:-Context}`;
    const root = createRepoFixture({
      "apps/web/.env": `BRAND=Acme\nVITE_APP_NAME="${literalName}"\n`,
    });

    loadRootDotenv({ root });
    expect(process.env.VITE_APP_NAME).toBe(literalName);
  });

  it("ignores a web fallback that exceeds the server app-name limit", () => {
    delete process.env.VITE_APP_NAME;
    const literalName = `\${COCKPIT_CONTEXT_ORGANIZATION_NAME:-Northwind Engineering} \${COCKPIT_CONTEXT_PRODUCT_NAME:-Cockpit Context}`;
    const root = createRepoFixture({
      "apps/web/.env": `VITE_APP_NAME="${literalName}"\n`,
    });

    loadRootDotenv({ root });
    expect(process.env.VITE_APP_NAME).toBeUndefined();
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
