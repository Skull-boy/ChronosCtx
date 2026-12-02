#!/usr/bin/env node
/**
 * Gate 1.16 — `chronos doctor` on a clean machine is all green.
 *
 * "Clean" means a fresh CHRONOS_HOME with nothing but the first-run migration.
 * The gate runs the real CLI, not a library call, so the executable contract
 * (argument parsing, JSON shape, exit code) is what is measured.
 *
 * Requires a built CLI (`corepack pnpm build`), which CI does before gates run.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages", "cli", "dist", "index.js");

if (!existsSync(CLI)) {
  process.stderr.write(`gate 1.16: ${CLI} is missing; run \`corepack pnpm build\` first\n`);
  process.exit(1);
}

const home = mkdtempSync(join(tmpdir(), "chronos-doctor-gate-"));
const env = { ...process.env, CHRONOS_HOME: home };
const baseline = JSON.parse(
  readFileSync(join(ROOT, "docs", "supply-chain", "baseline.json"), "utf8"),
);

const HEX64 = /^[0-9a-f]{64}$/;

function supplyChainContract(report) {
  const chain = report.supply_chain;
  if (typeof chain !== "object" || chain === null) {
    return { ok: false, reason: "doctor --supply-chain emitted no supply_chain object" };
  }
  const counts = chain.counts ?? {};
  const budget = chain.budget ?? {};
  const provenance = chain.provenance ?? {};
  const failures = [];

  if (chain.available !== true) failures.push("supply-chain script unavailable");
  if (chain.result !== "PASS" || chain.ok !== true)
    failures.push("supply-chain result is not PASS");
  if (!HEX64.test(chain.lockfile_hash ?? "")) failures.push("lockfile_hash is not a sha256");
  if (!HEX64.test(chain.dependency_digest ?? ""))
    failures.push("dependency_digest is not a sha256");
  if (!(counts.install_tree_packages >= 1)) failures.push("install tree is empty");
  if (!(counts.build_tree_packages >= 1)) failures.push("build tree is empty");
  if (counts.lifecycle_scripts !== baseline.buildTreeLifecyclePackages) {
    failures.push(
      `lifecycle ratchet is ${counts.lifecycle_scripts}, baseline is ${baseline.buildTreeLifecyclePackages}`,
    );
  }
  if (budget.verdict !== "pass") failures.push("direct-runtime budget did not pass");
  if (budget.direct_runtime > baseline.directRuntimeBudget) {
    failures.push("direct runtime exceeds the ADR-0025 budget");
  }
  if (!["checked", "skipped", "failed"].includes(provenance.status)) {
    failures.push(`unknown provenance status ${String(provenance.status)}`);
  }

  return {
    ok: failures.length === 0,
    reason: failures.join("; "),
    counts,
    budget,
    provenance: provenance.status,
    result: chain.result,
    lockfile_hash: chain.lockfile_hash,
    dependency_digest: chain.dependency_digest,
  };
}

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

let exitCode = 1;
try {
  const migrated = run(["migrate", "--json"]);
  if (migrated.status !== 0) {
    process.stderr.write(`gate 1.16: migrate failed\n${migrated.stderr ?? ""}`);
    process.exit(1);
  }

  const doctor = run(["doctor", "--json"]);
  const report = JSON.parse(doctor.stdout ?? "{}");

  const checks = Array.isArray(report.checks) ? report.checks : [];
  const failed = checks.filter((check) => check.ok !== true);
  const clean =
    report.ok === true && doctor.status === 0 && checks.length >= 5 && failed.length === 0;

  const chainRun = run(["doctor", "--supply-chain", "--json"]);
  const chainReport = JSON.parse(chainRun.stdout ?? "{}");
  const chain = supplyChainContract(chainReport);
  const ok = clean && chain.ok && chainRun.status === 0;

  process.stdout.write(
    `${JSON.stringify(
      {
        ok,
        home_was_clean: true,
        checks: checks.map((check) => ({ name: check.name, ok: check.ok, detail: check.detail })),
        exit_code: doctor.status,
        supply_chain: {
          ok: chain.ok,
          reason: chain.reason || null,
          result: chain.result ?? null,
          lockfile_hash: chain.lockfile_hash ?? null,
          dependency_digest: chain.dependency_digest ?? null,
          counts: chain.counts ?? null,
          budget: chain.budget ?? null,
          provenance: chain.provenance ?? null,
          exit_code: chainRun.status,
        },
      },
      null,
      2,
    )}\n`,
  );

  if (!ok) {
    if (!clean) process.stderr.write(`gate 1.16: ${failed.length} check(s) failed\n`);
    if (!chain.ok)
      process.stderr.write(`gate 1.16: supply chain contract failed: ${chain.reason}\n`);
  }
  exitCode = ok ? 0 : 1;
} catch (error) {
  process.stderr.write(`gate 1.16 crashed: ${String(error)}\n`);
  exitCode = 2;
} finally {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // A leaked temp directory is not a gate failure.
  }
}

process.exitCode = exitCode;
