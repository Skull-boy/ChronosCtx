---
"@chronos-ctx/shadow-git": minor
"@chronos-ctx/cli": minor
"@chronos-ctx/shared-types": patch
---

Add the Phase 2.2 incremental snapshot hot path: a persistent shadow index with checksummed corruption recovery and lease-serialised writes, a sharded content-addressed manifest updated from the watcher changed set, deterministic git tree materialisation with a full `git add -A` fallback, snapshot caps with explicit `CHECKPOINT_PARTIAL` reporting, `WATCHER_DRIFT` detection, and `chronos bench checkpoint` with budget and Phase 0 regression gates.
