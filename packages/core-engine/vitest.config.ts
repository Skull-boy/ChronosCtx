import { defineConfig } from "vitest/config";

/**
 * Gate 1.15: statement coverage is a release gate, not a vanity metric.
 * Test files and fixtures are excluded so the number describes shipped code.
 */
export default defineConfig({
  test: {
    // Several suites bootstrap a real shadow repository and libSQL database;
    // on Windows Defender adds seconds to those git spawns, exceeding the 5 s
    // default per-test timeout seen in CI (shadow relink flaked at 8.8 s).
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.fixture.ts", "src/**/__fixtures__/**"],
      thresholds: {
        statements: 85,
      },
    },
  },
});
