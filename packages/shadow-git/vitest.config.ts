import { defineConfig } from "vitest/config";

/**
 * The shadow-git package is git-only and owns the deterministic environment.
 * Its tests run against real `git` on a temporary directory; there is no mock
 * repository to drift from the command it claims to model.
 */
export default defineConfig({ test: {} });
