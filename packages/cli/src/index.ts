#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireDaemonLock,
  allocatePort,
  BootService,
  buildOpenApiDocument,
  CapsuleService,
  CONSTRAINT_EVIDENCE_KINDS,
  CONSTRAINT_SEVERITIES,
  CONSTRAINT_STATUSES,
  type ConstraintEvidenceInput,
  type ConstraintEvidenceKind,
  type ConstraintSeverity,
  type ConstraintStatus,
  clearDaemonState,
  collectDoctorChecks,
  countCheckpoints,
  DaemonServer,
  type DaemonState,
  daemonFiles,
  type Engine,
  getProjectById,
  IpcServer,
  isProcessAlive,
  isTokenScope,
  loadConfig,
  measureSurface,
  openEngine,
  PageInService,
  PORT_RANGE,
  type Project,
  probeFilesystem,
  readDaemonLockFor,
  readDaemonState,
  releaseDaemonLock,
  type TokenScope,
  TokenStore,
  verifyCapsuleDocument,
  writeDaemonState,
} from "@chronos-ctx/core-engine";
import { ChronosError, toToolErrorBody } from "@chronos-ctx/shared-types";
import { Command } from "commander";
import {
  type CheckpointBenchMode,
  formatCheckpointBenchReport,
  parseCheckpointBenchMode,
  parsePositiveInteger,
  runCheckpointBenchmark,
} from "./bench-checkpoint.js";

interface PackageManifest {
  version: string;
}

const manifest = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as PackageManifest;

const jsonRequested = process.argv.includes("--json");

function report(error: unknown): void {
  if (jsonRequested) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: toToolErrorBody(error) }, null, 2)}\n`,
    );
    return;
  }
  if (error instanceof ChronosError) {
    process.stderr.write(`chronos: ${error.code}: ${error.message}\n`);
    if (error.hint !== undefined) process.stderr.write(`         hint: ${error.hint}\n`);
    return;
  }
  process.stderr.write(`chronos: ${error instanceof Error ? error.message : String(error)}\n`);
}

async function projectByRef(engine: Engine, reference: string): Promise<Project> {
  const project = reference.startsWith("prj_")
    ? await getProjectById(engine.db, reference)
    : await engine.projects.bySlug(reference);
  if (project === null) {
    throw new ChronosError("PROJECT_NOT_FOUND", `project "${reference}" does not exist`);
  }
  return project;
}

function tokenStore(engine: Engine): TokenStore {
  return new TokenStore({
    file: join(engine.config.paths.tokens, "tokens.json"),
    clock: engine.clock,
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function readLogTail(file: string, count: number): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const lines = text.split(/\r?\n/u);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-Math.max(1, count));
}

async function waitForState(
  home: string,
  pid: number,
  timeoutMs: number,
): Promise<DaemonState | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readDaemonState(home);
    if (state !== null && state.pid === pid) return state;
    if (!isProcessAlive(pid)) return null;
    await delay(50);
  }
  return null;
}

function parseEvidenceKind(value: string): ConstraintEvidenceKind {
  if (!(CONSTRAINT_EVIDENCE_KINDS as readonly string[]).includes(value)) {
    throw new ChronosError(
      "INVALID_REQUEST",
      `unknown evidence kind "${value}" (expected ${CONSTRAINT_EVIDENCE_KINDS.join(", ")})`,
    );
  }
  return value as ConstraintEvidenceKind;
}

function parseSeverity(value: string): ConstraintSeverity {
  if (!(CONSTRAINT_SEVERITIES as readonly string[]).includes(value)) {
    throw new ChronosError(
      "INVALID_REQUEST",
      `unknown severity "${value}" (expected ${CONSTRAINT_SEVERITIES.join(", ")})`,
    );
  }
  return value as ConstraintSeverity;
}

function parseConstraintStatus(value: string): ConstraintStatus {
  if (!(CONSTRAINT_STATUSES as readonly string[]).includes(value)) {
    throw new ChronosError(
      "INVALID_REQUEST",
      `unknown status "${value}" (expected ${CONSTRAINT_STATUSES.join(", ")})`,
    );
  }
  return value as ConstraintStatus;
}

function evidenceFromOptions(options: {
  command?: string;
  exitCode?: number;
  logHash?: string;
  url?: string[];
}): ConstraintEvidenceInput | null {
  const evidence: ConstraintEvidenceInput = {};
  if (options.command !== undefined) evidence.command = options.command;
  if (options.exitCode !== undefined) evidence.exit_code = options.exitCode;
  if (options.logHash !== undefined) evidence.log_hash = options.logHash;
  if (options.url !== undefined && options.url.length > 0) evidence.urls = options.url;
  return Object.keys(evidence).length === 0 ? null : evidence;
}

interface SupplyChainScriptResult {
  counts?: {
    workspacePackages?: number;
    directRuntime?: number;
    runtimeClosurePackages?: number;
    buildTreePackages?: number;
    buildTreeLifecyclePackages?: number;
  };
  digests?: { lockfile?: string | null; dependencies?: string | null };
  budget?: {
    verdict?: string;
    max_direct_runtime?: number;
    direct_runtime?: number;
    shared_types_runtime_deps?: number;
    failures?: unknown[];
  };
  provenance?: {
    status?: string;
    release?: boolean;
    checked?: number;
    skipped?: boolean;
    failures?: number;
  };
  packageManager?: string | null;
  failures?: unknown[];
}

interface SupplyChainReport {
  available: boolean;
  ok: boolean;
  result: "PASS" | "FAIL" | "UNAVAILABLE";
  script: string | null;
  lockfile_hash: string | null;
  dependency_digest: string | null;
  counts: {
    workspace_packages: number;
    direct_runtime: number;
    install_tree_packages: number;
    build_tree_packages: number;
    lifecycle_scripts: number;
    runtime_lifecycle_failures: number;
  } | null;
  provenance: {
    status: string;
    release: boolean;
    checked: number;
    skipped: boolean;
    failures: number;
  } | null;
  budget: {
    verdict: string;
    max_direct_runtime: number;
    direct_runtime: number;
    shared_types_runtime_deps: number;
    failures: unknown[];
  } | null;
  package_manager: string | null;
  failures: unknown[];
  error?: string;
}

function findSupplyChainScript(): string | null {
  // Only the CLI's own checkout is trusted. Falling back to `process.cwd()`
  // would let a cloned repository execute an arbitrary script through doctor.
  const moduleRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const candidate = resolve(moduleRoot, "scripts", "check-supply-chain.mjs");
  return existsSync(candidate) ? candidate : null;
}

function countOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function unavailableSupplyChain(script: string | null, error: string): SupplyChainReport {
  return {
    available: false,
    ok: false,
    result: "UNAVAILABLE",
    script,
    lockfile_hash: null,
    dependency_digest: null,
    counts: null,
    provenance: null,
    budget: null,
    package_manager: null,
    failures: [],
    error,
  };
}

/** Projection of `scripts/check-supply-chain.mjs --json`, not a second policy. */
function collectSupplyChain(): SupplyChainReport {
  const script = findSupplyChainScript();
  if (script === null) {
    return unavailableSupplyChain(
      null,
      "scripts/check-supply-chain.mjs is not present (published artifacts do not include the repo scripts)",
    );
  }

  const result = spawnSync(process.execPath, [script, "--json"], {
    cwd: dirname(dirname(script)),
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    env: process.env,
  });
  const raw = `${result.stdout ?? ""}`.trim();
  if (raw.length === 0) {
    return unavailableSupplyChain(
      script,
      `${result.stderr ?? ""}`.trim() || `supply-chain check exited ${result.status ?? "unknown"}`,
    );
  }

  let parsed: SupplyChainScriptResult;
  try {
    parsed = JSON.parse(raw) as SupplyChainScriptResult;
  } catch {
    return unavailableSupplyChain(script, "supply-chain check did not return valid JSON");
  }
  if (parsed.counts === undefined || parsed.digests === undefined) {
    return unavailableSupplyChain(script, "supply-chain check returned an unexpected shape");
  }

  const failures = Array.isArray(parsed.failures) ? parsed.failures : [];
  const budgetFailures = Array.isArray(parsed.budget?.failures) ? parsed.budget.failures : [];
  const runtimeLifecycleFailures = failures.filter((failure) => {
    if (typeof failure !== "object" || failure === null) return false;
    return (failure as { rule?: unknown }).rule === 1;
  }).length;
  const ok = result.status === 0 && failures.length === 0;

  return {
    available: true,
    ok,
    result: ok ? "PASS" : "FAIL",
    script,
    lockfile_hash: parsed.digests.lockfile ?? null,
    dependency_digest: parsed.digests.dependencies ?? null,
    counts: {
      workspace_packages: countOrZero(parsed.counts.workspacePackages),
      direct_runtime: countOrZero(parsed.counts.directRuntime),
      install_tree_packages: countOrZero(parsed.counts.runtimeClosurePackages),
      build_tree_packages: countOrZero(parsed.counts.buildTreePackages),
      lifecycle_scripts: countOrZero(parsed.counts.buildTreeLifecyclePackages),
      runtime_lifecycle_failures: runtimeLifecycleFailures,
    },
    provenance: {
      status: parsed.provenance?.status ?? "unknown",
      release: parsed.provenance?.release === true,
      checked: countOrZero(parsed.provenance?.checked),
      skipped: parsed.provenance?.skipped === true,
      failures: countOrZero(parsed.provenance?.failures),
    },
    budget: {
      verdict: parsed.budget?.verdict ?? "unknown",
      max_direct_runtime: countOrZero(parsed.budget?.max_direct_runtime),
      direct_runtime: countOrZero(parsed.budget?.direct_runtime),
      shared_types_runtime_deps: countOrZero(parsed.budget?.shared_types_runtime_deps),
      failures: budgetFailures,
    },
    package_manager: parsed.packageManager ?? null,
    failures,
  };
}

const program = new Command();
program
  .name("chronos")
  .description("ChronosCtx — stateful context and time travel for LLM coding agents")
  .version(manifest.version, "-v, --version");

program
  .command("migrate")
  .description("apply forward migrations, or report pending ones with --check/--dry-run")
  .option("--check", "report pending migrations without applying them", false)
  .option("--dry-run", "alias for --check", false)
  .option("--to <version>", "apply migrations up to this level only")
  .option("--json", "machine-readable output", false)
  .action(async (options: { check: boolean; dryRun: boolean; to?: string; json: boolean }) => {
    const dryRun = options.check || options.dryRun;
    let target: number | undefined;
    if (options.to !== undefined) {
      target = Number(options.to);
      if (!Number.isInteger(target) || target < 0) {
        throw new ChronosError(
          "UNSUPPORTED",
          `--to expects a non-negative integer, got "${options.to}"`,
        );
      }
    }
    const engine = await openEngine({ migrate: false });
    try {
      const result = await engine.migrate(
        target === undefined ? { dryRun } : { dryRun, to: target },
      );
      const pending = result.pending.map((migration) => ({
        version: migration.version,
        name: migration.name,
      }));

      if (options.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: pending.length === 0,
              from: result.from,
              to: result.to,
              applied: result.applied,
              pending,
              dry_run: dryRun,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(`schema: ${result.from} -> ${result.to}\n`);
        if (dryRun) {
          process.stdout.write(
            pending.length === 0
              ? "migrations: up to date\n"
              : `migrations: ${pending.length} pending (${pending.map((m) => m.name).join(", ")})\n`,
          );
        } else {
          process.stdout.write(
            result.applied.length === 0
              ? "migrations: already up to date\n"
              : `migrations: applied ${result.applied.map((m) => `${m.version}:${m.name}`).join(", ")}\n`,
          );
        }
      }

      if (dryRun && pending.length > 0) process.exitCode = 1;
    } finally {
      engine.close();
    }
  });

program
  .command("doctor")
  .description("check the database, pragmas, disk, git, ports, daemon state and runtime")
  .option("--supply-chain", "also run the repository supply-chain policy check", false)
  .option("--repair", "rebuild missing or corrupt shadow repositories", false)
  .option("--json", "machine-readable output", false)
  .action(async (options: { supplyChain: boolean; repair: boolean; json: boolean }) => {
    const engine = await openEngine({ migrate: false });
    try {
      const status = await engine.status();
      const checks = await collectDoctorChecks(engine, { repair: options.repair });
      const supplyChain = options.supplyChain ? collectSupplyChain() : null;
      const ok = checks.every((check) => check.ok) && (supplyChain === null || supplyChain.ok);
      const report = {
        ok,
        version: manifest.version,
        home: status.config.home,
        database: status.database,
        schema: status.schema,
        checks,
        ...(supplyChain === null ? {} : { supply_chain: supplyChain }),
      };

      if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(`chronos ${manifest.version}\n`);
        process.stdout.write(`  home      ${status.config.home}\n`);
        process.stdout.write(`  database  ${status.database.file}\n`);
        for (const check of checks) {
          process.stdout.write(`  ${check.ok ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}\n`);
        }
        if (supplyChain !== null) {
          process.stdout.write("\nsupply chain\n");
          if (!supplyChain.available || supplyChain.counts === null) {
            process.stdout.write(`  FAIL  supply_chain: ${supplyChain.error ?? "unavailable"}\n`);
          } else {
            process.stdout.write(`  lockfile      ${supplyChain.lockfile_hash ?? "missing"}\n`);
            process.stdout.write(`  dependencies  ${supplyChain.dependency_digest}\n`);
            process.stdout.write(
              `  install tree  ${supplyChain.counts.install_tree_packages} packages, ` +
                `${supplyChain.counts.runtime_lifecycle_failures} lifecycle failures\n`,
            );
            process.stdout.write(
              `  build tree    ${supplyChain.counts.build_tree_packages} packages, ` +
                `${supplyChain.counts.lifecycle_scripts} declare lifecycle scripts (ratcheted)\n`,
            );
            process.stdout.write(
              `  budget        ${supplyChain.budget?.verdict.toUpperCase() ?? "UNKNOWN"} ` +
                `(${supplyChain.counts.direct_runtime}/${supplyChain.budget?.max_direct_runtime ?? "?"} direct)\n`,
            );
            process.stdout.write(
              `  provenance    ${supplyChain.provenance?.status ?? "unknown"}\n`,
            );
            process.stdout.write(
              `  result        ${supplyChain.result}` +
                (supplyChain.failures.length > 0
                  ? ` (${supplyChain.failures.length} failures)`
                  : "") +
                "\n",
            );
          }
        }
        process.stdout.write(ok ? "\nall checks passed\n" : "\none or more checks failed\n");
      }

      if (!ok) process.exitCode = 1;
    } finally {
      engine.close();
    }
  });

program
  .command("boot <project>")
  .description("print the bounded boot index")
  .option("-b, --branch <branch>", "branch name")
  .option("--max-tokens <n>", "token budget", (value: string) => Number(value))
  .option("--summaries", "include node summaries", false)
  .option("--json", "machine-readable output", false)
  .action(
    async (
      reference: string,
      options: { branch?: string; maxTokens?: number; summaries: boolean; json: boolean },
    ) => {
      const engine = await openEngine();
      try {
        const project = await projectByRef(engine, reference);
        const boot = new BootService({ db: engine.db });
        const result = await boot.boot({
          projectId: project.id,
          ...(options.branch === undefined ? {} : { branch: options.branch }),
          ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          includeSummaries: options.summaries,
        });
        if (options.json) {
          process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
        } else {
          process.stdout.write(`${result.text}\n`);
        }
      } finally {
        engine.close();
      }
    },
  );

program
  .command("page-in <project>")
  .description("page in node detail within a token budget")
  .option("-b, --branch <branch>", "branch name")
  .option("-p, --path <paths...>", "node paths (space separated)")
  .option("--max-tokens <n>", "token budget", (value: string) => Number(value))
  .option("--format <format>", "markdown or json", "markdown")
  .option("--json", "machine-readable output", false)
  .action(
    async (
      reference: string,
      options: {
        branch?: string;
        path?: string[];
        maxTokens?: number;
        format: string;
        json: boolean;
      },
    ) => {
      if (options.path === undefined || options.path.length === 0) {
        throw new ChronosError("PATH_INVALID", "page-in requires at least one --path");
      }
      const engine = await openEngine();
      try {
        const project = await projectByRef(engine, reference);
        const pager = new PageInService({ db: engine.db });
        const result = await pager.pageIn({
          projectId: project.id,
          paths: options.path,
          ...(options.branch === undefined ? {} : { branch: options.branch }),
          ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          format: options.format === "json" ? "json" : "markdown",
        });
        if (options.json) {
          process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
        } else {
          process.stdout.write(`${result.text}\n`);
        }
      } finally {
        engine.close();
      }
    },
  );

program
  .command("surface")
  .description("measure the MCP tool surface against the token budget")
  .option("--profile <profile>", "full or lean", "full")
  .option("--json", "machine-readable output", false)
  .action((options: { profile: string; json: boolean }) => {
    if (options.profile !== "full" && options.profile !== "lean") {
      throw new ChronosError("UNSUPPORTED", `unknown profile "${options.profile}"`);
    }
    const measurement = measureSurface(options.profile);
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, ...measurement }, null, 2)}\n`);
      return;
    }
    process.stdout.write(
      `profile ${measurement.profile}: ${measurement.tools} tools, ${measurement.total_tokens} tokens\n`,
    );
    process.stdout.write(
      `  instructions ${measurement.instructions_tokens} · schemas ${measurement.schema_tokens}\n`,
    );
    process.stdout.write(
      `  target ${measurement.target} · hard ${measurement.hard_cap} · lean ${measurement.lean_cap}\n`,
    );
    for (const tool of measurement.per_tool) {
      process.stdout.write(`  ${tool.name}  ${tool.tokens}\n`);
    }
    const verdict = measurement.within_target
      ? "within target"
      : measurement.within_hard
        ? "within hard cap"
        : "OVER HARD CAP";
    process.stdout.write(`  ${verdict}\n`);
    if (!measurement.within_hard) process.exitCode = 1;
  });

const bench = program
  .command("bench")
  .description("measure hot-path budgets on local, deterministic fixtures");

bench
  .command("checkpoint")
  .description("measure incremental or reconciliation snapshot latency")
  .option(
    "--files <count>",
    "file count to benchmark (repeatable; default 200, 2000, 20000)",
    (value: string, previous: string[]) => [...previous, value],
    [],
  )
  .option("--mode <mode>", "incremental, reconcile or both", "both")
  .option("--iters <n>", "iterations per series (default 30; 10 at 20k files)")
  .option("--mutations <n>", "files edited per iteration", "10")
  .option("--json", "machine-readable output", false)
  .action(
    (options: {
      files: string[];
      mode: string;
      iters?: string;
      mutations: string;
      json: boolean;
    }) => {
      const requestedFiles = options.files.length === 0 ? ["200", "2000", "20000"] : options.files;
      const files = requestedFiles.map((value) => parsePositiveInteger(value, "--files"));
      const mode = parseCheckpointBenchMode(options.mode);
      const modes: CheckpointBenchMode[] = mode === "both" ? ["incremental", "reconcile"] : [mode];
      const iterations =
        options.iters === undefined ? undefined : parsePositiveInteger(options.iters, "--iters");
      const mutations = parsePositiveInteger(options.mutations, "--mutations");
      const report = runCheckpointBenchmark({
        files,
        modes,
        mutations,
        ...(iterations === undefined ? {} : { iterations }),
      });
      if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(formatCheckpointBenchReport(report));
      }
      if (!report.ok) process.exitCode = 1;
    },
  );

const capsuleCommand = program
  .command("capsule")
  .description("render and verify re-hydration capsules");

capsuleCommand
  .command("export <project>")
  .description("render a capsule from a checkpoint snapshot")
  .option("-b, --branch <branch>", "branch name")
  .option("-c, --checkpoint <id>", "checkpoint id (defaults to the branch head)")
  .option("--max-tokens <n>", "token budget", (value: string) => Number(value))
  .option("--objective <text>", "override the objective line")
  .option("--out <file>", "write to a file (.json writes text + JSON)")
  .option("--json", "machine-readable output", false)
  .action(
    async (
      reference: string,
      options: {
        branch?: string;
        checkpoint?: string;
        maxTokens?: number;
        objective?: string;
        out?: string;
        json: boolean;
      },
    ) => {
      const engine = await openEngine();
      try {
        const project = await projectByRef(engine, reference);
        const capsule = new CapsuleService({ db: engine.db });
        const result = await capsule.export({
          projectId: project.id,
          ...(options.branch === undefined ? {} : { branch: options.branch }),
          ...(options.checkpoint === undefined ? {} : { checkpointId: options.checkpoint }),
          ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          ...(options.objective === undefined ? {} : { objective: options.objective }),
        });

        if (options.out !== undefined) {
          const asJson = options.out.toLowerCase().endsWith(".json");
          writeFileSync(
            options.out,
            asJson
              ? `${JSON.stringify({ text: result.text, capsule: result.capsule }, null, 2)}\n`
              : result.text,
            "utf8",
          );
        }

        if (options.json) {
          process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
        } else if (options.out === undefined) {
          process.stdout.write(`${result.text}\n`);
        } else {
          process.stdout.write(
            `capsule written to ${options.out} (${result.tokens} tokens, ${result.capsule.render_hash})\n`,
          );
        }
      } finally {
        engine.close();
      }
    },
  );

capsuleCommand
  .command("verify <file>")
  .description("recompute a capsule render hash and refuse a doctored file")
  .option("--hash <hash>", "expected render hash")
  .option("--json", "machine-readable output", false)
  .action((file: string, options: { hash?: string; json: boolean }) => {
    const content = readFileSync(file, "utf8");
    const verification = verifyCapsuleDocument(content, options.hash ?? null);
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ...verification }, null, 2)}\n`);
    } else {
      process.stdout.write(`render_hash ${verification.computed}\n`);
      if (verification.expected !== null) {
        process.stdout.write(`expected    ${verification.expected}\n`);
      }
      if (verification.reason !== null) process.stdout.write(`${verification.reason}\n`);
      process.stdout.write(verification.ok ? "ok\n" : "FAILED\n");
    }
    if (!verification.ok) process.exitCode = 1;
  });

program
  .command("stats")
  .description("snapshot dedupe and checkpoint counts")
  .option("--dedupe", "report dedupe savings explicitly", false)
  .option("-p, --project <slug>", "limit to one project")
  .option("--json", "machine-readable output", false)
  .action(async (options: { dedupe: boolean; project?: string; json: boolean }) => {
    const engine = await openEngine();
    try {
      const projects =
        options.project === undefined
          ? await engine.projects.list()
          : [await engine.projects.bySlug(options.project)];
      if (projects.some((row) => row === null)) {
        throw new ChronosError("PROJECT_NOT_FOUND", `project "${options.project}" does not exist`);
      }

      const rows = [];
      for (const project of projects) {
        if (project === null) continue;
        const snapshots = await engine.snapshots.stats(project.id);
        const checkpoints = await countCheckpoints(engine.db, project.id);
        rows.push({
          slug: project.slug,
          project_id: project.id,
          checkpoints,
          snapshot_rows: snapshots.rows,
          distinct_content_roots: snapshots.distinctContentRoots,
          snapshot_bytes: snapshots.bytes,
          deduped_snapshots: Math.max(0, checkpoints - snapshots.rows),
        });
      }

      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, projects: rows }, null, 2)}\n`);
      } else if (rows.length === 0) {
        process.stdout.write("no projects\n");
      } else {
        for (const row of rows) {
          process.stdout.write(
            `${row.slug}  checkpoints=${row.checkpoints}  snapshots=${row.snapshot_rows}  ` +
              `roots=${row.distinct_content_roots}  deduped=${row.deduped_snapshots}  ` +
              `bytes=${row.snapshot_bytes}\n`,
          );
        }
      }
    } finally {
      engine.close();
    }
  });

const api = program.command("api").description("inspect the generated HTTP contract");

api
  .command("openapi")
  .description("write the OpenAPI 3.1 document generated from the daemon schemas")
  .requiredOption("--out <file>", "output file, or - for stdout")
  .option("--json", "machine-readable summary", false)
  .action((options: { out: string; json: boolean }) => {
    const document = buildOpenApiDocument({ version: manifest.version });
    const text = `${JSON.stringify(document, null, 2)}\n`;
    if (options.out === "-") {
      process.stdout.write(text);
      return;
    }

    writeFileSync(options.out, text);
    const paths = Object.keys(document.paths).length;
    const tools = Object.keys(document.paths).filter((path) =>
      path.startsWith("/v1/tools/"),
    ).length;
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, out: options.out, paths, tools }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(`wrote ${options.out} (${paths} paths, ${tools} tools)\n`);
    }
  });

const constraints = program
  .command("constraints")
  .description("record failed approaches and promote them to blocking");

constraints
  .command("flag <project>")
  .description("record a failed approach so it is not retried")
  .option("-b, --branch <branch>", "branch the observation belongs to", "main")
  .option("--project-global", "apply the constraint to every branch", false)
  .option("-n, --node <path>", "attach the constraint to a node path")
  .requiredOption("-a, --approach <text>", "imperative description of the failed approach")
  .requiredOption("-r, --reason <text>", "observed failure reason")
  .option(
    "--evidence-kind <kind>",
    `evidence kind: ${CONSTRAINT_EVIDENCE_KINDS.join("|")}`,
    "agent_reported",
  )
  .option(
    "--severity <severity>",
    `requested severity: ${CONSTRAINT_SEVERITIES.join("|")}`,
    "caution",
  )
  .option("--command <command>", "command that produced the evidence")
  .option("--exit-code <code>", "evidence exit code", (value: string) => Number(value))
  .option("--log-hash <hash>", "sha256 of the redacted log")
  .option("--url <url...>", "evidence URL (repeatable)")
  .option("--json", "machine-readable output", false)
  .action(
    async (
      reference: string,
      options: {
        branch: string;
        projectGlobal: boolean;
        node?: string;
        approach: string;
        reason: string;
        evidenceKind: string;
        severity: string;
        command?: string;
        exitCode?: number;
        logHash?: string;
        url?: string[];
        json: boolean;
      },
    ) => {
      const engine = await openEngine();
      try {
        const project = await projectByRef(engine, reference);
        const result = await engine.constraints.flagDeadEnd({
          projectId: project.id,
          branch: options.projectGlobal ? null : options.branch,
          ...(options.node === undefined ? {} : { nodePath: options.node }),
          failedApproach: options.approach,
          failureReason: options.reason,
          evidenceKind: parseEvidenceKind(options.evidenceKind),
          severity: parseSeverity(options.severity),
          evidence: evidenceFromOptions(options),
          sourceSurface: "cli",
        });

        if (options.json) {
          process.stdout.write(`${JSON.stringify({ ok: true, result }, null, 2)}\n`);
        } else {
          const row = result.constraint;
          process.stdout.write(
            `${row.id}  ${row.severity}  occurrences=${row.occurrences}  ` +
              `branch=${row.branch ?? "*"}  node=${row.nodePath ?? "*"}\n`,
          );
          if (result.dedupeHit) process.stdout.write("dedupe: existing row incremented\n");
          for (const warning of result.warnings) {
            process.stdout.write(`warning: ${warning.code}: ${warning.message}\n`);
          }
        }
      } finally {
        engine.close();
      }
    },
  );

constraints
  .command("list <project>")
  .description("list negative constraints, blocking first")
  .option("-b, --branch <branch>", "include this branch and project-global rows")
  .option("--status <status>", `filter status: ${CONSTRAINT_STATUSES.join("|")}`)
  .option("--limit <n>", "maximum rows", (value: string) => Number(value), 50)
  .option("--json", "machine-readable output", false)
  .action(
    async (
      reference: string,
      options: { branch?: string; status?: string; limit: number; json: boolean },
    ) => {
      const engine = await openEngine();
      try {
        const project = await projectByRef(engine, reference);
        const rows = await engine.constraints.list(project.id, {
          ...(options.branch === undefined ? {} : { branch: options.branch }),
          ...(options.status === undefined
            ? {}
            : { status: parseConstraintStatus(options.status) }),
          limit: options.limit,
        });

        if (options.json) {
          process.stdout.write(`${JSON.stringify({ ok: true, constraints: rows }, null, 2)}\n`);
        } else if (rows.length === 0) {
          process.stdout.write("no constraints\n");
        } else {
          for (const row of rows) {
            process.stdout.write(
              `${row.id}  ${row.severity}  occurrences=${row.occurrences}  ` +
                `branch=${row.branch ?? "*"}  node=${row.nodePath ?? "*"}  ${row.failedApproach}\n`,
            );
          }
        }
      } finally {
        engine.close();
      }
    },
  );

constraints
  .command("promote <id>")
  .description("promote a constraint to blocking with human/CI attribution")
  .option("--by <actor>", "promoter identity", "user:local")
  .option("--evidence <verification-event-id>", "verification event backing the promotion")
  .option("--json", "machine-readable output", false)
  .action(async (id: string, options: { by: string; evidence?: string; json: boolean }) => {
    const engine = await openEngine();
    try {
      const promoted = await engine.constraints.promote(id, {
        promotedBy: options.by,
        ...(options.evidence === undefined ? {} : { evidenceEventId: options.evidence }),
      });

      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, constraint: promoted }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `${promoted.id}  ${promoted.severity}  promoted_by=${promoted.promotedBy}\n`,
        );
      }
    } finally {
      engine.close();
    }
  });

const daemon = program.command("daemon").description("run and inspect the loopback daemon");

daemon
  .command("probe <path>")
  .description("classify a path and report whether it is safe for CHRONOS_HOME")
  .option("--json", "machine-readable output", false)
  .action((path: string, options: { json: boolean }) => {
    const result = probeFilesystem(path);
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: result.safe, ...result }, null, 2)}\n`);
    } else {
      process.stdout.write(`${result.path}\n`);
      process.stdout.write(`  kind      ${result.kind}\n`);
      process.stdout.write(`  fs_type   ${result.fs_type ?? "unknown"}\n`);
      process.stdout.write(`  safe      ${result.safe ? "yes" : "NO"}\n`);
      process.stdout.write(`  evidence  ${result.evidence}\n`);
      if (!result.safe && result.remediation !== undefined) {
        process.stdout.write(`  fix       ${result.remediation}\n`);
      }
    }
    if (!result.safe) process.exitCode = 1;
  });

daemon
  .command("serve")
  .description("serve the loopback HTTP and/or IPC API in the foreground")
  .option(
    "--port <n>",
    "port to bind (0 selects an ephemeral port)",
    (value: string) => Number(value),
    4870,
  )
  .option(
    "--auto",
    `allocate a port from the per-user range ${PORT_RANGE.start}-${PORT_RANGE.end}`,
    false,
  )
  .option("--ipc", "also listen on the local IPC socket", false)
  .option("--ipc-only", "listen only on IPC; bind no TCP port", false)
  .option(
    "--idle <seconds>",
    "shut down after this many idle seconds (0 disables)",
    (value: string) => Number(value),
    0,
  )
  .option("--anonymous", "allow requests without a bearer token (local testing only)", false)
  .option("--json", "machine-readable startup output", false)
  .action(
    async (options: {
      port: number;
      auto: boolean;
      ipc: boolean;
      ipcOnly: boolean;
      idle: number;
      anonymous: boolean;
      json: boolean;
    }) => {
      const engine = await openEngine();
      const home = engine.config.home;
      const ipcEnabled = options.ipc || options.ipcOnly;
      let server: DaemonServer | undefined;
      let ipc: IpcServer | undefined;
      let locked = false;
      let stateWritten = false;
      try {
        const tokens = tokenStore(engine);
        if (!options.ipcOnly && !options.anonymous && (await tokens.list()).length === 0) {
          throw new ChronosError("UNAUTHORIZED", "no daemon tokens exist", {
            hint:
              "run `chronos token issue --label local --scope read --scope write` first, " +
              "or pass --anonymous for a throwaway loopback session",
          });
        }

        const lock = await acquireDaemonLock(home, {
          pid: process.pid,
          protocol: options.ipcOnly ? "ipc" : "http",
          created_at: engine.clock.now(),
        });
        if (!lock.acquired) {
          throw new ChronosError("CONFLICT", "another daemon holds run/daemon.lock", {
            hint: "run `chronos daemon status`, or `chronos daemon stop` first",
            details: { pid: lock.holder?.pid ?? null },
          });
        }
        locked = true;

        const startServer = async (
          port: number,
        ): Promise<{ server: DaemonServer; url: string; port: number }> => {
          const candidate = new DaemonServer({
            engine,
            tokens,
            allowAnonymous: options.anonymous,
            port,
            idleTimeoutMs: Math.max(0, options.idle) * 1000,
            version: manifest.version,
            logger: (event) => {
              if (options.json) process.stdout.write(`${JSON.stringify(event)}\n`);
            },
          });
          try {
            const result = await candidate.start();
            return { server: candidate, ...result };
          } catch (error) {
            await candidate.stop().catch(() => {});
            throw error;
          }
        };

        let started: { server: DaemonServer; url: string; port: number } | undefined;
        if (!options.ipcOnly) {
          if (options.auto) {
            // Probing a port and binding it are separate steps, so retry when a
            // racing process wins the port in between.
            for (let attempt = 0; attempt < 8 && started === undefined; attempt += 1) {
              const candidatePort = await allocatePort(PORT_RANGE);
              try {
                started = await startServer(candidatePort);
              } catch (error) {
                if (error instanceof ChronosError && error.code === "PORT_RANGE_EXHAUSTED") {
                  continue;
                }
                throw error;
              }
            }
            if (started === undefined) {
              throw new ChronosError("PORT_RANGE_EXHAUSTED", "no daemon port could be bound", {
                details: { range: PORT_RANGE },
              });
            }
          } else {
            started = await startServer(options.port);
          }
          server = started.server;
        }

        let ipcPath: string | null = null;
        if (ipcEnabled) {
          ipc = new IpcServer({
            engine,
            version: manifest.version,
            logger: (event) => {
              if (options.json) process.stdout.write(`${JSON.stringify(event)}\n`);
            },
          });
          ipcPath = await ipc.start();
        }

        const state: DaemonState = {
          version: 1,
          pid: process.pid,
          protocol: options.ipcOnly ? "ipc" : "http",
          port: started?.port ?? null,
          url: started?.url ?? null,
          ipc_path: ipcPath,
          started_at: engine.clock.now(),
          cli_version: manifest.version,
        };
        await writeDaemonState(home, state);
        stateWritten = true;

        if (options.json) {
          process.stdout.write(
            `${JSON.stringify({
              ok: true,
              url: started?.url ?? null,
              port: started?.port ?? null,
              ipc_path: ipcPath,
              pid: process.pid,
              anonymous: options.anonymous,
            })}\n`,
          );
        } else {
          if (started !== undefined) {
            process.stdout.write(`chronos daemon listening on ${started.url}\n`);
          }
          if (ipcPath !== null) {
            process.stdout.write(`chronos daemon IPC listening on ${ipcPath}\n`);
          }
          if (options.anonymous && started !== undefined) {
            process.stdout.write(
              "warning: anonymous loopback access is enabled; use only for local testing\n",
            );
          }
        }

        await new Promise<void>((resolve) => {
          const shutdown = (): void => resolve();
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
      } finally {
        if (ipc !== undefined) await ipc.stop().catch(() => {});
        if (server !== undefined) await server.stop().catch(() => {});
        if (locked) {
          if (stateWritten) await clearDaemonState(home);
          await releaseDaemonLock(home);
        }
        engine.close();
      }
    },
  );

daemon
  .command("start")
  .description("start a detached daemon and wait until it is listening")
  .option("--json", "machine-readable output", false)
  .action(async (options: { json: boolean }) => {
    const config = loadConfig();
    const existing = await readDaemonState(config.home);
    if (existing !== null && isProcessAlive(existing.pid)) {
      if (options.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, running: true, already_running: true, ...existing })}\n`,
        );
      } else {
        process.stdout.write(
          `chronos daemon already running (pid ${existing.pid}) on ` +
            `${existing.url ?? existing.ipc_path ?? "unknown"}\n`,
        );
      }
      return;
    }

    const held = await readDaemonLockFor(config.home);
    if (held !== null && isProcessAlive(held.pid)) {
      throw new ChronosError("CONFLICT", `daemon lock is held by pid ${held.pid}`, {
        hint: "Wait for it to finish starting, or run `chronos daemon status`.",
        details: { pid: held.pid, protocol: held.protocol },
      });
    }

    // Stale discovery or lock from a crashed daemon: clean before spawning.
    await clearDaemonState(config.home);
    await releaseDaemonLock(config.home);

    const entry = process.argv[1];
    if (entry === undefined) {
      throw new ChronosError("INTERNAL", "cannot locate the CLI entry point to spawn");
    }

    const files = daemonFiles(config.home);
    mkdirSync(join(config.home, "logs"), { recursive: true });
    const child = ((): ReturnType<typeof spawn> => {
      const logFd = openSync(files.log, "a");
      try {
        return spawn(process.execPath, [entry, "daemon", "serve", "--auto", "--json", "--ipc"], {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          windowsHide: true,
          env: process.env,
        });
      } finally {
        closeSync(logFd);
      }
    })();
    child.unref();

    const pid = child.pid;
    if (pid === undefined) {
      throw new ChronosError("INTERNAL", "the daemon process did not spawn");
    }

    const state = await waitForState(config.home, pid, 15_000);
    if (state === null) {
      const tail = readLogTail(files.log, 20);
      throw new ChronosError("INTERNAL", "the daemon did not start", {
        hint: `Inspect ${files.log}`,
        details: { pid, log: files.log, tail },
      });
    }

    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, running: true, ...state })}\n`);
    } else {
      process.stdout.write(
        `chronos daemon started (pid ${state.pid}) on ` +
          `${state.url ?? state.ipc_path ?? "unknown"}\n`,
      );
    }
  });

daemon
  .command("stop")
  .description("stop a running daemon and clear its lock and discovery files")
  .option("--json", "machine-readable output", false)
  .action(async (options: { json: boolean }) => {
    const config = loadConfig();
    const state = await readDaemonState(config.home);

    if (state === null || !isProcessAlive(state.pid)) {
      const reason = state === null ? "not_running" : "stale_state";
      await clearDaemonState(config.home);
      await releaseDaemonLock(config.home);
      if (state !== null && state.ipc_path !== null && process.platform !== "win32") {
        rmSync(state.ipc_path, { force: true });
      }
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, stopped: false, reason })}\n`);
      } else {
        process.stdout.write(
          state === null ? "chronos daemon is not running\n" : "cleared stale daemon state\n",
        );
      }
      return;
    }

    try {
      process.kill(state.pid, "SIGTERM");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") {
        throw new ChronosError("INTERNAL", `cannot signal daemon pid ${state.pid}`, {
          cause: error,
        });
      }
    }

    const deadline = Date.now() + 5_000;
    while (isProcessAlive(state.pid) && Date.now() < deadline) {
      await delay(50);
    }
    if (isProcessAlive(state.pid)) {
      throw new ChronosError("CONFLICT", `daemon pid ${state.pid} did not stop`, {
        hint: "Terminate the process manually, then run `chronos daemon stop` again.",
        details: { pid: state.pid },
      });
    }

    await clearDaemonState(config.home);
    await releaseDaemonLock(config.home);
    if (state.ipc_path !== null && process.platform !== "win32") {
      rmSync(state.ipc_path, { force: true });
    }
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, stopped: true, pid: state.pid })}\n`);
    } else {
      process.stdout.write(`chronos daemon stopped (pid ${state.pid})\n`);
    }
  });

daemon
  .command("status")
  .description("report whether a daemon is running and whether it answers /v1/health")
  .option("--json", "machine-readable output", false)
  .action(async (options: { json: boolean }) => {
    const config = loadConfig();
    const state = await readDaemonState(config.home);
    const lock = await readDaemonLockFor(config.home);
    const alive = state !== null && isProcessAlive(state.pid);

    let health: unknown = null;
    if (alive && state !== null && state.url !== null) {
      try {
        const response = await fetch(`${state.url}/v1/health`, {
          signal: AbortSignal.timeout(1_500),
        });
        if (response.ok) health = await response.json();
      } catch {
        // A reachable PID with an unreachable port is reported as not running.
      }
    }

    const running =
      alive && state !== null && (state.url !== null ? health !== null : state.ipc_path !== null);
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, running, state, lock, health }, null, 2)}\n`,
      );
    } else if (!alive) {
      process.stdout.write("chronos daemon is not running\n");
    } else if (state !== null) {
      process.stdout.write(`chronos daemon running (pid ${state.pid})\n`);
      process.stdout.write(`  url       ${state.url ?? "none (ipc-only)"}\n`);
      process.stdout.write(`  ipc       ${state.ipc_path ?? "none"}\n`);
      process.stdout.write(`  protocol  ${state.protocol}\n`);
      process.stdout.write(
        `  health    ${state.url === null ? "ipc-only" : health === null ? "unreachable" : "ok"}\n`,
      );
    }
    if (!running) process.exitCode = 1;
  });

daemon
  .command("logs")
  .description("print the tail of the detached daemon log")
  .option("-n, --lines <n>", "number of trailing lines", (value: string) => Number(value), 50)
  .option("--json", "machine-readable output", false)
  .action((options: { lines: number; json: boolean }) => {
    const config = loadConfig();
    const files = daemonFiles(config.home);
    const lines = readLogTail(files.log, options.lines);
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, path: files.log, lines }, null, 2)}\n`);
      return;
    }
    if (lines.length === 0) {
      process.stdout.write("no daemon log yet\n");
      return;
    }
    process.stdout.write(`${lines.join("\n")}\n`);
  });

const token = program.command("token").description("issue, list and revoke daemon bearer tokens");

token
  .command("issue")
  .description("issue a scoped token; the plaintext is printed once")
  .option("--label <label>", "human-readable label", "local")
  .option("--scope <scope...>", "scopes: read, write, admin", ["read"])
  .option("--expires-in <days>", "expiry in days (omit for no expiry)", (value: string) =>
    Number(value),
  )
  .option("--json", "machine-readable output", false)
  .action(
    async (options: { label: string; scope: string[]; expiresIn?: number; json: boolean }) => {
      const scopes: TokenScope[] = options.scope.map((scope) => {
        if (!isTokenScope(scope)) {
          throw new ChronosError("INVALID_REQUEST", `unknown token scope "${scope}"`);
        }
        return scope;
      });

      const engine = await openEngine();
      try {
        const store = tokenStore(engine);
        const now = engine.clock.now();
        const expiresAt =
          options.expiresIn === undefined ? null : now + options.expiresIn * 86_400_000;
        if (expiresAt !== null && !(expiresAt > now)) {
          throw new ChronosError(
            "INVALID_REQUEST",
            "--expires-in must be a positive number of days",
          );
        }

        const issued = await store.issue({ label: options.label, scopes, expiresAt });
        if (options.json) {
          process.stdout.write(
            `${JSON.stringify({ ok: true, token: issued.token, ...issued.metadata }, null, 2)}\n`,
          );
        } else {
          process.stdout.write(`token ${issued.token}\n`);
          process.stdout.write(`  id       ${issued.metadata.id}\n`);
          process.stdout.write(`  scopes   ${issued.metadata.scopes.join(", ")}\n`);
          process.stdout.write(
            `  expires  ${
              issued.metadata.expires_at === null
                ? "never"
                : new Date(issued.metadata.expires_at).toISOString()
            }\n`,
          );
          process.stdout.write("\nstore this token now; it cannot be recovered\n");
        }
      } finally {
        engine.close();
      }
    },
  );

token
  .command("list")
  .description("list token metadata without secrets")
  .option("--json", "machine-readable output", false)
  .action(async (options: { json: boolean }) => {
    const engine = await openEngine();
    try {
      const rows = await tokenStore(engine).list();
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, tokens: rows }, null, 2)}\n`);
      } else if (rows.length === 0) {
        process.stdout.write("no tokens\n");
      } else {
        for (const row of rows) {
          process.stdout.write(
            `${row.id}  ${row.label}  ${row.scopes.join(",")}  ` +
              `${row.expired ? "expired" : row.expires_at === null ? "never" : new Date(row.expires_at).toISOString()}\n`,
          );
        }
      }
    } finally {
      engine.close();
    }
  });

token
  .command("revoke <id>")
  .description("revoke a token by id")
  .option("--json", "machine-readable output", false)
  .action(async (id: string, options: { json: boolean }) => {
    const engine = await openEngine();
    try {
      const revoked = await tokenStore(engine).revoke(id);
      if (!revoked) {
        throw new ChronosError("INVALID_REQUEST", `token ${id} does not exist`);
      }
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, revoked: id }, null, 2)}\n`);
      } else {
        process.stdout.write(`revoked ${id}\n`);
      }
    } finally {
      engine.close();
    }
  });

const project = program.command("project").description("create, list and fork projects");

function parseObjectStore(value: string): "home" | "portable" {
  if (value === "home" || value === "portable") return value;
  throw new ChronosError("INVALID_REQUEST", `unknown object store "${value}"`, {
    hint: 'use "home" or "portable"',
  });
}

project
  .command("create <slug>")
  .description("create a project and its default branch")
  .option("-n, --name <name>", "human-readable name")
  .option("-b, --default-branch <branch>", "default branch name", "main")
  .option("-w, --workspace <path>", "workspace root (local only, never synced)")
  .option("--object-store <mode>", "object store location: home|portable", "home")
  .option("--json", "machine-readable output", false)
  .action(
    async (
      slug: string,
      options: {
        name?: string;
        defaultBranch: string;
        workspace?: string;
        objectStore: string;
        json: boolean;
      },
    ) => {
      const objectStore = parseObjectStore(options.objectStore);
      const engine = await openEngine();
      try {
        const created = await engine.projects.create({
          slug,
          name: options.name ?? slug,
          defaultBranch: options.defaultBranch,
          workspaceRoot: options.workspace ?? null,
          objectStore,
        });
        if (options.json) {
          process.stdout.write(
            `${JSON.stringify(
              { ok: true, project: created.project, branch: created.branch },
              null,
              2,
            )}\n`,
          );
        } else {
          process.stdout.write(
            `${created.project.slug}  ${created.project.id}  (branch ${created.branch.name})\n`,
          );
        }
      } finally {
        engine.close();
      }
    },
  );

project
  .command("relink <slug>")
  .description("move a project's shadow object store between home and portable")
  .option("--object-store <mode>", "target object store: home|portable")
  .option("--json", "machine-readable output", false)
  .action(async (slug: string, options: { objectStore?: string; json: boolean }) => {
    if (options.objectStore === undefined) {
      throw new ChronosError("INVALID_REQUEST", "--object-store is required", {
        hint: 'use "home" or "portable"',
      });
    }
    const mode = parseObjectStore(options.objectStore);
    const engine = await openEngine();
    try {
      const found = await engine.projects.bySlug(slug);
      if (found === null) {
        throw new ChronosError("PROJECT_NOT_FOUND", `project "${slug}" does not exist`);
      }
      const result = await engine.shadow.relink(found.id, mode);
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      } else {
        process.stdout.write(
          result.moved
            ? `${slug}: moved ${result.from.object_store_dir} -> ${result.to.object_store_dir}\n`
            : `${slug}: already using ${mode}\n`,
        );
      }
    } finally {
      engine.close();
    }
  });

project
  .command("list")
  .description("list projects")
  .option("--json", "machine-readable output", false)
  .action(async (options: { json: boolean }) => {
    const engine = await openEngine();
    try {
      const projects = await engine.projects.list();
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, projects }, null, 2)}\n`);
      } else if (projects.length === 0) {
        process.stdout.write("no projects\n");
      } else {
        for (const row of projects) {
          process.stdout.write(`${row.slug}\t${row.id}\t${row.defaultBranch}\n`);
        }
      }
    } finally {
      engine.close();
    }
  });

project
  .command("fork <project> <branch>")
  .description("create a logical fork that shares the version sequence")
  .option("-f, --from <branch>", "base branch")
  .option("--json", "machine-readable output", false)
  .action(async (reference: string, branch: string, options: { from?: string; json: boolean }) => {
    const engine = await openEngine();
    try {
      const target = reference.startsWith("prj_")
        ? { id: reference }
        : ((await engine.projects.bySlug(reference)) ?? null);
      if (target === null) {
        throw new ChronosError("PROJECT_NOT_FOUND", `project "${reference}" does not exist`);
      }
      const created = await engine.projects.fork(target.id, branch, {
        ...(options.from === undefined ? {} : { fromBranch: options.from }),
      });
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, branch: created }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `${created.projectId}  ${created.name}  (base ${created.baseBranch})\n`,
        );
      }
    } finally {
      engine.close();
    }
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  report(error);
  process.exitCode = 1;
});
