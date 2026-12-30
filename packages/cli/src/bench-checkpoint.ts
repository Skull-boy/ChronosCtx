import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { initShadowRepo, WorkspaceSnapshotter } from "@chronos-ctx/core-engine";
import { ChronosError } from "@chronos-ctx/shared-types";

/**
 * `chronos bench checkpoint` (roadmap §2.2, §6.2 gates 2.2/2.2b).
 *
 * The measured operation is the snapshot hot path only: watcher-supplied
 * changed paths -> content-addressed blobs -> manifest shards -> snapshot_id.
 * Git materialisation is explicitly outside this number because ADR-0026 moves
 * it to commit/export/rewind. Results carry only the OS label and timings; no
 * hostname, CPU, path or OS build is ever printed, so local output cannot leak a
 * machine inventory.
 */

export type CheckpointBenchMode = "incremental" | "reconcile";

export interface CheckpointBenchBaseline {
  p50_ms: number;
  p95_ms: number;
  source: "docs/phase0/REPORT.md";
}

export interface CheckpointBenchBudget {
  p50_ms: number | null;
  p95_ms: number | null;
}

export interface CheckpointBenchRegression {
  p50_ratio: number;
  p95_ratio: number;
  tolerance: number;
  ok: boolean;
}

export interface CheckpointBenchSample {
  files: number;
  tracked_files: number;
  mode: CheckpointBenchMode;
  iterations: number;
  mutated_files_per_iteration: number;
  prime_ms: number;
  p50_ms: number;
  p95_ms: number;
  min_ms: number;
  max_ms: number;
  mean_ms: number;
  budget: CheckpointBenchBudget;
  budget_ok: boolean;
  baseline: CheckpointBenchBaseline | null;
  regression: CheckpointBenchRegression | null;
  regression_ok: boolean;
  ok: boolean;
}

export interface CheckpointBenchReport {
  platform: NodeJS.Platform;
  modes: CheckpointBenchMode[];
  files: number[];
  baseline_tolerance: number;
  results: CheckpointBenchSample[];
  ok: boolean;
}

export interface CheckpointBenchOptions {
  files: readonly number[];
  modes: readonly CheckpointBenchMode[];
  iterations?: number;
  mutations?: number;
}

interface BaselineRow {
  p50: number;
  p95: number;
}

/**
 * Published Phase 0 numbers from docs/phase0/REPORT.md §3.3–§3.4 (aggregate
 * design cost, not a host inventory). A regression gate compares a fresh run
 * on the same class of OS against the published figure with 25% tolerance.
 */
const PHASE0_BASELINES: Partial<
  Record<
    NodeJS.Platform,
    Readonly<Record<number, Partial<Record<CheckpointBenchMode, BaselineRow>>>>
  >
> = {
  linux: {
    2000: {
      incremental: { p50: 5.4, p95: 6.7 },
      reconcile: { p50: 61, p95: 71 },
    },
    20000: {
      incremental: { p50: 32.5, p95: 40.6 },
      reconcile: { p50: 340, p95: 384 },
    },
  },
  win32: {
    2000: {
      incremental: { p50: 24.0, p95: 27.8 },
      reconcile: { p50: 526, p95: 569 },
    },
    20000: {
      incremental: { p50: 46.7, p95: 58.1 },
      reconcile: { p50: 2680, p95: 2812 },
    },
  },
};

export const REGRESSION_TOLERANCE = 0.25;

const WORDS = [
  "export",
  "const",
  "function",
  "return",
  "await",
  "async",
  "type",
  "interface",
  "import",
  "from",
  "if",
  "else",
  "for",
  "while",
  "throw",
  "new",
  "class",
  "extends",
  "implements",
  "readonly",
  "string",
  "number",
  "boolean",
  "Promise",
] as const;

function nextRandom(state: { value: number }): number {
  let s = state.value >>> 0 || 1;
  s ^= s << 13;
  s >>>= 0;
  s ^= s >>> 17;
  s ^= s << 5;
  s >>>= 0;
  state.value = s;
  return s / 0x1_0000_0000;
}

function makePool(bytes: number, seed: number): Buffer {
  const random = { value: seed };
  const parts: string[] = [];
  let written = 0;
  while (written < bytes) {
    const count = 6 + Math.floor(nextRandom(random) * 10);
    const line: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const word = WORDS[Math.floor(nextRandom(random) * WORDS.length)] ?? "export";
      line.push(`${word}${1 + Math.floor(nextRandom(random) * 89)}`);
    }
    const text = `${line.join(" ")}\n`;
    parts.push(text);
    written += text.length;
  }
  return Buffer.from(parts.join(""), "utf8");
}

function filePathFor(i: number): string {
  return `src/m${i % 40}/p${i % 97}/f${i}.ts`;
}

function fileContent(pool: Buffer, i: number): Buffer {
  const size = 180 + ((i * 37) % 4200);
  const offset = (i * 7919) % (pool.length - size - 1);
  return pool.subarray(offset, offset + size);
}

function createFixture(root: string, files: number, pool: Buffer): void {
  mkdirSync(root, { recursive: true });
  const made = new Set<string>();
  for (let i = 0; i < files; i += 1) {
    const abs = join(root, ...filePathFor(i).split("/"));
    const dir = dirname(abs);
    if (!made.has(dir)) {
      mkdirSync(dir, { recursive: true });
      made.add(dir);
    }
    writeFileSync(abs, fileContent(pool, i));
  }
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.chronos/\n*.log\n", "utf8");
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "chronos-checkpoint-bench", version: "1.0.0" }, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    join(root, "README.md"),
    "# checkpoint benchmark fixture\n\nDeterministic content, generated locally.\n",
    "utf8",
  );
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
  mkdirSync(join(root, ".chronos"), { recursive: true });
  writeFileSync(join(root, ".chronos", "state.json"), '{"ignored":true}\n', "utf8");
  writeFileSync(join(root, "debug.log"), "ignored\n", "utf8");
}

function mutate(root: string, count: number, salt: number, files: number, pool: Buffer): string[] {
  const changed: string[] = [];
  for (let j = 0; j < count; j += 1) {
    const i = (j * 13 + salt * 7) % files;
    const rel = filePathFor(i);
    const abs = join(root, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(
      abs,
      Buffer.concat([fileContent(pool, i), Buffer.from(`// edit ${salt}:${j}\n`)]),
    );
    changed.push(rel);
  }
  return changed;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  if (sorted.length === 1) return sorted[0] ?? Number.NaN;
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const lowValue = sorted[low] ?? Number.NaN;
  const highValue = sorted[high] ?? lowValue;
  if (low === high) return lowValue;
  return lowValue + (highValue - lowValue) * (rank - low);
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function baselineFor(
  platform: NodeJS.Platform,
  files: number,
  mode: CheckpointBenchMode,
): CheckpointBenchBaseline | null {
  const row = PHASE0_BASELINES[platform]?.[files]?.[mode];
  if (row === undefined) return null;
  return { p50_ms: row.p50, p95_ms: row.p95, source: "docs/phase0/REPORT.md" };
}

function budgetFor(
  platform: NodeJS.Platform,
  files: number,
  mode: CheckpointBenchMode,
): CheckpointBenchBudget {
  // Roadmap targets are stated for ≤ 2k files. The 20k incremental run is
  // governed by the Phase 0 regression comparison instead.
  if (mode === "incremental" && files <= 2000) {
    return { p50_ms: 15, p95_ms: 60 };
  }
  if (mode === "reconcile" && files <= 2000) {
    if (platform === "linux") return { p50_ms: null, p95_ms: 250 };
    if (platform === "win32") return { p50_ms: null, p95_ms: 800 };
  }
  return { p50_ms: null, p95_ms: null };
}

function runOne(input: {
  files: number;
  mode: CheckpointBenchMode;
  iterations: number;
  mutations: number;
  pool: Buffer;
}): CheckpointBenchSample {
  const root = mkdtempSync(join(tmpdir(), "chronos-cp-bench-"));
  const workspace = join(root, "workspace");
  try {
    createFixture(workspace, input.files, input.pool);
    const initialized = initShadowRepo({
      home: join(root, "home"),
      workspace,
      projectId: `prj_bench_${input.mode}_${input.files}`,
    });
    const snapshotter = new WorkspaceSnapshotter({ location: initialized.location });

    const primeStarted = performance.now();
    const primed = snapshotter.capture({ mode: "reconcile", throwOnDrift: false });
    const primeMs = performance.now() - primeStarted;

    const samples: number[] = [];
    for (let i = 0; i < input.iterations; i += 1) {
      const salt = 1000 + i;
      const changed = mutate(workspace, input.mutations, salt, input.files, input.pool);
      const started = performance.now();
      if (input.mode === "incremental") {
        const result = snapshotter.capture({
          mode: "incremental",
          changedPaths: changed,
          throwOnDrift: false,
        });
        if (result.mode !== "incremental") {
          throw new ChronosError(
            "INTERNAL",
            `benchmark expected the incremental path after priming, got ${result.mode}`,
          );
        }
      } else {
        snapshotter.capture({ mode: "reconcile", throwOnDrift: false });
      }
      samples.push(performance.now() - started);
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const mean = sorted.reduce((sum, value) => sum + value, 0) / Math.max(1, sorted.length);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const budget = budgetFor(process.platform, input.files, input.mode);
    const budgetOk =
      (budget.p50_ms === null || p50 <= budget.p50_ms) &&
      (budget.p95_ms === null || p95 <= budget.p95_ms);
    const baseline = baselineFor(process.platform, input.files, input.mode);
    const regression: CheckpointBenchRegression | null =
      baseline === null
        ? null
        : {
            p50_ratio: round(p50 / baseline.p50_ms),
            p95_ratio: round(p95 / baseline.p95_ms),
            tolerance: REGRESSION_TOLERANCE,
            ok:
              p50 <= baseline.p50_ms * (1 + REGRESSION_TOLERANCE) &&
              p95 <= baseline.p95_ms * (1 + REGRESSION_TOLERANCE),
          };
    const regressionOk = regression?.ok ?? true;
    return {
      files: input.files,
      tracked_files: primed.manifest.count,
      mode: input.mode,
      iterations: input.iterations,
      mutated_files_per_iteration: input.mutations,
      prime_ms: round(primeMs),
      p50_ms: round(p50),
      p95_ms: round(p95),
      min_ms: round(sorted[0] ?? Number.NaN),
      max_ms: round(sorted[sorted.length - 1] ?? Number.NaN),
      mean_ms: round(mean),
      budget,
      budget_ok: budgetOk,
      baseline,
      regression,
      regression_ok: regressionOk,
      ok: budgetOk && regressionOk,
    };
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A Windows antivirus scan can still hold a file; the temp dir is not
      // part of the measurement result.
    }
  }
}

export function parsePositiveInteger(value: string, label: string): number {
  if (!/^\d+$/u.test(value)) {
    throw new ChronosError(
      "INVALID_REQUEST",
      `${label} must be a positive integer, got "${value}"`,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ChronosError(
      "INVALID_REQUEST",
      `${label} must be a positive integer, got "${value}"`,
    );
  }
  return parsed;
}

export function parseCheckpointBenchMode(value: string): CheckpointBenchMode | "both" {
  if (value === "incremental" || value === "reconcile" || value === "both") return value;
  throw new ChronosError(
    "INVALID_REQUEST",
    `unknown benchmark mode "${value}" (expected incremental, reconcile or both)`,
  );
}

export function runCheckpointBenchmark(options: CheckpointBenchOptions): CheckpointBenchReport {
  const files = [...new Set(options.files)].sort((a, b) => a - b);
  if (files.length === 0) {
    throw new ChronosError("INVALID_REQUEST", "at least one --files count is required");
  }
  if (options.modes.length === 0) {
    throw new ChronosError("INVALID_REQUEST", "at least one benchmark mode is required");
  }
  const pool = makePool(1 << 20, 1);
  const results: CheckpointBenchSample[] = [];
  for (const fileCount of files) {
    const iterations = options.iterations ?? (fileCount >= 20_000 ? 10 : 30);
    const mutations = options.mutations ?? 10;
    for (const mode of options.modes) {
      results.push(runOne({ files: fileCount, mode, iterations, mutations, pool }));
    }
  }
  return {
    platform: process.platform,
    modes: [...options.modes],
    files,
    baseline_tolerance: REGRESSION_TOLERANCE,
    results,
    ok: results.every((result) => result.ok),
  };
}

export function formatCheckpointBenchReport(report: CheckpointBenchReport): string {
  const lines = [`checkpoint benchmark (${report.platform})`];
  lines.push(
    "  files  mode         p50 ms  p95 ms  budget                    baseline 25%  verdict",
  );
  for (const result of report.results) {
    const budgetText = [
      result.budget.p50_ms === null ? "" : `p50<=${result.budget.p50_ms}`,
      result.budget.p95_ms === null ? "" : `p95<=${result.budget.p95_ms}`,
    ]
      .filter((part) => part.length > 0)
      .join(" ");
    const baselineText =
      result.baseline === null
        ? "-"
        : `p50 ${result.baseline.p50_ms} / p95 ${result.baseline.p95_ms}`;
    const verdict = result.ok ? "PASS" : "FAIL";
    lines.push(
      `  ${String(result.files).padEnd(6)} ${result.mode.padEnd(12)} ` +
        `${result.p50_ms.toFixed(2).padStart(6)}  ${result.p95_ms.toFixed(2).padStart(6)}  ` +
        `${(budgetText || "-").padEnd(25)} ${baselineText.padEnd(13)} ${verdict}`,
    );
  }
  lines.push(report.ok ? "PASS" : "FAIL");
  return `${lines.join("\n")}\n`;
}
