import { defineConfig } from "vitest/config";

/**
 * The shadow-git package is git-only and owns the deterministic environment.
 * Its tests run against real `git` on a temporary directory; there is no mock
 * repository to drift from the command it claims to model. Windows spends
 * several seconds in Defender on the first `git init`, so the default 5 s
 * per-test budget is too tight for a real process.
 */
export default defineConfig({ test: { testTimeout: 30_000 } });
