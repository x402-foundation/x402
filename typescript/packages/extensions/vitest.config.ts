import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig(({ mode }) => ({
  test: {
    env: loadEnv(mode, process.cwd(), ""),
    projects: [
      { extends: true, test: { name: "node" } },
      {
        // Browsers, Workers, Deno and Bun load jose's WebCrypto build, which is stricter
        // about keys than the Node build.
        extends: true,
        ssr: { resolve: { conditions: ["workerd"] } },
        test: {
          name: "webcrypto",
          include: [
            "test/offer-receipt-header-jwk-webcrypto.test.ts",
            "test/offer-receipt-jws-verification.test.ts",
          ],
          server: { deps: { inline: ["jose"] } },
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "**/*.d.ts", "**/gen/**", "**/dist/**"],
      reportsDirectory: "./coverage",
      reporter: ["text", "json-summary"],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
  plugins: [tsconfigPaths({ projects: ["."] })],
}));
