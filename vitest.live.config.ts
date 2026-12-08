import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/explore/src/schema-portability.live.test.ts"],
    maxWorkers: 1,
  },
});
