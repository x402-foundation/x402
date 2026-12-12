import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/integrations/**/*.test.ts"],
    testTimeout: 180000,
    fileParallelism: false,
  },
});
