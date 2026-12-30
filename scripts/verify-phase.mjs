#!/usr/bin/env node
/**
 * Phase gate runner (§6.2). A gate is a *measured assertion*, not a checklist:
 * every implemented check runs a command or reads an artifact and reports what
 * it observed. Unimplemented gates report `pending` and fail the run, so a
 * phase cannot be declared complete by omission.
 *
 * Usage:
 *   node scripts/verify-phase.mjs --phase 1
 *   node scripts/verify-phase.mjs --phase 1 --json
 *   node scripts/verify-phase.mjs --phase 1 --only 1.1
 *   node scripts/verify-phase.mjs --list
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);

function flag(name) {
  return argv.includes(`--${name}`);
}

function option(name) {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

const PHASES = {
  0: [
    {
      id: "0.10",
      assertion: "Written Phase 0 verdict committed with GO",
      run: () => {
        const file = join(ROOT, "docs", "phase0", "REPORT.md");
        if (!existsSync(file)) return { ok: false, detail: "docs/phase0/REPORT.md is missing" };
        const text = readFileSync(file, "utf8");
        // The verdict sentence is normative prose, so match it loosely on the
        // two facts that matter: GO, and the conditional amendment set.
        const go = /GO for Phase 1/u.test(text);
        const conditional = /A1[–-]A8/u.test(text);
        return {
          ok: go && conditional,
          detail:
            go && conditional
              ? "GO for Phase 1, conditional on A1–A8"
              : `verdict=${go ? "GO" : "missing"} amendments=${conditional ? "A1–A8" : "missing"}`,
        };
      },
    },
    {
      id: "0.11",
      assertion: "Phase 0 harness and measurements are reproducible from the repo",
      run: () => {
        const required = [
          "bench/checkpoint.mjs",
          "bench/manifest.mjs",
          "bench/rewind.mjs",
          "bench/determinism.mjs",
          "bench/tokens.mjs",
          "bench/supplychain.mjs",
          "docs/phase0/METHOD.md",
        ];
        const missing = required.filter((file) => !existsSync(join(ROOT, file)));
        return {
          ok: missing.length === 0,
          detail: missing.length === 0 ? "harness complete" : `missing: ${missing.join(", ")}`,
        };
      },
    },
  ],
  1: [
    {
      id: "1.1",
      assertion: "Migration from empty DB succeeds; PRAGMA table_info parity with Drizzle",
      command: {
        bin: "corepack",
        args: ["pnpm", "-F", "@chronos-ctx/core-engine", "test"],
      },
    },
    {
      id: "1.2",
      assertion: "10k random commit sequences: zero unevidenced verified heads",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/epistemic/invariant.test.ts",
        ],
      },
    },
    {
      id: "1.3",
      assertion: "Web-surface verified attempts rejected (12/12)",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/services/epistemic.test.ts",
        ],
      },
    },
    {
      id: "1.4",
      assertion: "Boot payload on 300-node fixture ≤150/≤200 tokens",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/paging/boot.test.ts",
        ],
      },
    },
    {
      id: "1.5",
      assertion: "page_in 12 paths, max_tokens=1200, envelope counted",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/paging/page-in.test.ts",
        ],
      },
    },
    {
      id: "1.6",
      assertion: "Capsule render determinism, no timestamp-like fields",
      command: {
        bin: "corepack",
        args: ["pnpm", "-F", "@chronos-ctx/core-engine", "exec", "vitest", "run", "src/capsule"],
      },
    },
    {
      id: "1.7",
      assertion: "VERSION_CONFLICT returns current version + hash, no write",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/services/commit.test.ts",
          "-t",
          "VERSION_CONFLICT",
        ],
      },
    },
    {
      id: "1.8",
      assertion: "Freshness correctness across 5k generated histories",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/epistemic/freshness.test.ts",
        ],
      },
    },
    {
      id: "1.9",
      assertion: "Snapshot dedupe: 200 checkpoints, 3 states → 3 rows",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/services/checkpoints.test.ts",
          "-t",
          "200 checkpoints",
        ],
      },
    },
    {
      id: "1.10",
      assertion: "Snapshot identity split: equal content_root, 2 rows",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/services/checkpoints.test.ts",
          "-t",
          "content_root",
        ],
      },
    },
    {
      id: "1.11",
      assertion: "Fork/commit interleavings: 1,000 across 3 branches",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/services/interleaving.test.ts",
        ],
      },
    },
    {
      id: "1.12",
      assertion: "Tool-surface measurement ≤1,200 hard / ≤900 target",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/paging/tools.test.ts",
        ],
      },
    },
    {
      id: "1.13",
      assertion: "Loopback Host/Origin rejection suite (8/8)",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/core-engine",
          "exec",
          "vitest",
          "run",
          "src/daemon/server.test.ts",
        ],
      },
    },
    {
      id: "1.14",
      assertion: "Network/synced-drive probe refuses with UNSAFE_FILESYSTEM",
      command: {
        bin: "corepack",
        args: [
          "pnpm",
          "-F",
          "@chronos-ctx/shadow-git",
          "exec",
          "vitest",
          "run",
          "src/filesystem.test.ts",
        ],
      },
    },
    {
      id: "1.15",
      assertion: "Coverage ≥85% statements in core-engine and shared-types",
      command: { bin: "node", args: ["scripts/gate-coverage.mjs"] },
    },
    {
      id: "1.16",
      assertion: "chronos doctor on a clean machine is all green",
      command: { bin: "node", args: ["scripts/gate-doctor.mjs"] },
    },
    {
      id: "1.17",
      assertion: "Release dry-run install contract",
      command: { bin: "node", args: ["scripts/build-release.mjs", "--dry-run"] },
    },
    {
      id: "1.18",
      assertion: "Install/build trees match ADR-0025 budgets",
      command: { bin: "node", args: ["scripts/check-supply-chain.mjs"] },
    },
  ],
  2: [
    {
      id: "2.1",
      assertion:
        "User .git untouched: no new refs/commits/reflog/config entries after 100 checkpoints",
    },
    {
      id: "2.2",
      assertion:
        "Incremental checkpoint p50/p95 @2k files, warm manifest (budget and <=25% vs Phase 0)",
      run: () => runCheckpointBenchGate("incremental"),
    },
    {
      id: "2.2b",
      assertion: "Reconciliation scan p95 @2k files (<=250 ms linux / <=800 ms win32)",
      run: () => runCheckpointBenchGate("reconcile"),
    },
    {
      id: "2.3",
      assertion: "Cold checkpoint p95 @20k files (<=1,500 ms linux/macOS; win32 published)",
    },
    {
      id: "2.4",
      assertion:
        "Rewind p95 @2k files, changed-path checkout (<=400 ms linux/macOS; win32 published)",
    },
    {
      id: "2.5",
      assertion: "Crash at 8 injection points: 0 lost versions, 0 visible half-checkpoints",
    },
    {
      id: "2.6",
      assertion:
        "Rewind after permission/symlink/read-only/type-conflict failures restores backup, exit 3",
    },
    {
      id: "2.7",
      assertion: "--dry-run mutates nothing (DB row counts + tree hash)",
    },
    {
      id: "2.8",
      assertion:
        "Cross-OS replay checkpoint on Linux, restore on Windows with autocrlf=true: 0 spurious diffs",
    },
    {
      id: "2.9",
      assertion: "Fork with 300 nodes: <2 s, no blob copies (objects size delta <1 MB)",
    },
    {
      id: "2.10",
      assertion: "Watch: green run creates checkpoint + evidence; 2 red runs create nothing",
    },
    {
      id: "2.11",
      assertion: "No-git fallback passes the same restore/crash/dedupe suites",
    },
    {
      id: "2.12",
      assertion: "Dirty worktree rewind refused with WORKTREE_DIRTY + drifted files (3/3)",
    },
    {
      id: "2.13",
      assertion:
        "Concurrent write during rewind rejected with WRITE_REJECTED_BRANCH_QUIESCED, resumes after",
    },
    {
      id: "2.14",
      assertion: "Snapshot dedupe: 200 checkpoints, 3 states (3 rows, 0 duplicate bytes)",
    },
    {
      id: "2.15",
      assertion: "Side effects in rolled-back window reported, never claimed undone",
    },
  ],
};

function runCheckpointBenchGate(mode) {
  const result = spawnSync(
    process.execPath,
    [
      "packages/cli/dist/index.js",
      "bench",
      "checkpoint",
      "--files",
      "2000",
      "--mode",
      mode,
      "--json",
    ],
    { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`
    .trim()
    .split(/\r?\n/u)
    .slice(-12)
    .join("\n");
  if (result.status !== 0) {
    return { ok: false, detail: `exit ${result.status}`, output };
  }
  let report;
  try {
    report = JSON.parse(result.stdout ?? "");
  } catch {
    return { ok: false, detail: "benchmark output was not JSON", output };
  }
  const sample = report.results?.[0];
  if (sample === undefined) {
    return { ok: false, detail: "benchmark produced no samples", output };
  }
  const budget = [
    sample.budget?.p50_ms === null ? null : `p50<=${sample.budget.p50_ms}`,
    sample.budget?.p95_ms === null ? null : `p95<=${sample.budget.p95_ms}`,
  ]
    .filter((part) => part !== null)
    .join(" ");
  const regression =
    sample.baseline === null
      ? "no Phase 0 baseline for this OS"
      : `vs Phase 0 p50 ${sample.baseline.p50_ms} / p95 ${sample.baseline.p95_ms} (<=25%)`;
  const ok = report.ok === true && sample.ok === true;
  return {
    ok,
    detail: `p50 ${sample.p50_ms} ms / p95 ${sample.p95_ms} ms; ${budget || "no explicit budget"}; ${regression}`,
    ...(ok ? {} : { output }),
  };
}

function runCommand(bin, args) {
  const executable = process.platform === "win32" && bin === "corepack" ? "corepack.cmd" : bin;
  const result = spawnSync(executable, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
  return {
    ok: result.status === 0,
    detail: result.status === 0 ? "passed" : `exit ${result.status}`,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`
      .trim()
      .split(/\r?\n/u)
      .slice(-12)
      .join("\n"),
  };
}

const phaseArg = option("phase");
const only = option("only");

if (flag("list")) {
  for (const [phase, gates] of Object.entries(PHASES)) {
    process.stdout.write(`phase ${phase}\n`);
    for (const gate of gates) {
      process.stdout.write(
        `  ${gate.id}  ${gate.assertion}${gate.run || gate.command ? "" : "  [pending]"}\n`,
      );
    }
  }
  process.exit(0);
}

const phase = phaseArg === undefined ? 1 : Number(phaseArg);
const gates = PHASES[phase];

if (gates === undefined) {
  process.stderr.write(`unknown phase: ${phaseArg} (known: ${Object.keys(PHASES).join(", ")})\n`);
  process.exit(2);
}

const selected = only === undefined ? gates : gates.filter((gate) => gate.id === only);
if (selected.length === 0) {
  process.stderr.write(`no gate matches --only ${only}\n`);
  process.exit(2);
}

const results = [];
for (const gate of selected) {
  let outcome;
  if (gate.run) {
    outcome = gate.run();
  } else if (gate.command) {
    outcome = runCommand(gate.command.bin, gate.command.args);
  } else {
    outcome = { ok: false, detail: "not implemented", pending: true };
  }
  results.push({ id: gate.id, assertion: gate.assertion, ...outcome });
}

const failures = results.filter((result) => !result.ok);

if (flag("json")) {
  process.stdout.write(
    `${JSON.stringify(
      {
        phase,
        passed: results.length - failures.length,
        failed: failures.filter((r) => r.pending !== true).length,
        pending: failures.filter((r) => r.pending === true).length,
        gates: results,
      },
      null,
      2,
    )}\n`,
  );
} else {
  process.stdout.write(`phase ${phase} gate run\n`);
  for (const result of results) {
    const mark = result.ok ? "PASS" : result.pending === true ? "PEND" : "FAIL";
    process.stdout.write(`  ${mark}  ${result.id}  ${result.assertion}\n`);
    if (!result.ok && result.output) {
      for (const line of result.output.split("\n")) process.stdout.write(`         ${line}\n`);
    } else if (!result.ok && result.detail) {
      process.stdout.write(`         ${result.detail}\n`);
    }
  }
  process.stdout.write(
    `\n  ${results.length - failures.length}/${results.length} gates satisfied` +
      (failures.length === 0 ? "\n" : `; ${failures.length} outstanding\n`),
  );
}

process.exitCode = failures.length === 0 ? 0 : 1;
