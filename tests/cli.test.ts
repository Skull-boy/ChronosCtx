import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(
  ROOT,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "chronos.CMD" : "chronos",
);

function runCli(args: string[], home: string) {
  const options = {
    cwd: ROOT,
    env: { ...process.env, CHRONOS_HOME: home },
    encoding: "utf8" as const,
  };
  if (process.platform === "win32") {
    const command = [BIN, ...args].map((part) => `"${part}"`).join(" ");
    return spawnSync(command, { ...options, shell: true });
  }
  return spawnSync(BIN, args, options);
}

function withHome(fn: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "chronos-cli-"));
  try {
    fn(home);
  } finally {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows can hold a WAL handle for a moment after the CLI exits.
    }
  }
}

describe("short CLI invocation", () => {
  it("runs through the workspace chronos bin", () => {
    withHome((home) => {
      const manifest = JSON.parse(
        readFileSync(join(ROOT, "packages", "cli", "package.json"), "utf8"),
      ) as { version: string };
      const result = runCli(["--version"], home);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe(manifest.version);
    });
  });

  it("creates and lists a project with short commands", () => {
    withHome((home) => {
      const created = runCli(["project", "create", "toy-api"], home);
      expect(created.status).toBe(0);
      expect(created.stdout).toContain("toy-api");

      const listed = runCli(["project", "list", "--json"], home);
      expect(listed.status).toBe(0);
      const body = JSON.parse(listed.stdout) as {
        ok: boolean;
        projects: Array<{ slug: string }>;
      };
      expect(body.ok).toBe(true);
      expect(body.projects.map((project) => project.slug)).toEqual(["toy-api"]);
    });
  });

  it("documents the short form in README and the fixture", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const fixture = readFileSync(join(ROOT, "examples", "toy-api", "README.md"), "utf8");
    expect(readme).not.toContain("node packages/cli/dist/index.js");
    expect(fixture).not.toContain("node packages/cli/dist/index.js");
    expect(readme).toContain("pnpm chronos project create");
  });

  it("bench checkpoint reports privacy-safe timings against budgets and baselines", () => {
    withHome((home) => {
      const result = runCli(
        [
          "bench",
          "checkpoint",
          "--files",
          "12",
          "--mode",
          "incremental",
          "--iters",
          "2",
          "--mutations",
          "2",
          "--json",
        ],
        home,
      );
      // Shared CI runners can miss the budget on a cold Windows Defender scan;
      // the contract is that the report is emitted and exit status mirrors it.
      expect([0, 1], result.stderr).toContain(result.status);
      const report = JSON.parse(result.stdout) as {
        platform: string;
        files: number[];
        modes: string[];
        baseline_tolerance: number;
        ok: boolean;
        results: Array<{
          files: number;
          tracked_files: number;
          mode: string;
          iterations: number;
          mutated_files_per_iteration: number;
          p50_ms: number;
          p95_ms: number;
          budget: { p50_ms: number | null; p95_ms: number | null };
          budget_ok: boolean;
          baseline: { source: string } | null;
          regression_ok: boolean;
          ok: boolean;
        }>;
      };
      expect(report.platform).toBe(process.platform);
      expect(report.files).toEqual([12]);
      expect(report.modes).toEqual(["incremental"]);
      expect(report.baseline_tolerance).toBe(0.25);
      expect(report.results).toHaveLength(1);
      const sample = report.results[0];
      expect(sample?.files).toBe(12);
      expect(sample?.mode).toBe("incremental");
      expect(sample?.iterations).toBe(2);
      expect(sample?.mutated_files_per_iteration).toBe(2);
      expect(sample?.tracked_files).toBeGreaterThanOrEqual(12);
      expect(sample?.budget).toEqual({ p50_ms: 15, p95_ms: 60 });
      expect(typeof sample?.p50_ms).toBe("number");
      expect(typeof sample?.p95_ms).toBe("number");
      expect(sample?.budget_ok).toBe(
        (sample?.p50_ms ?? Number.POSITIVE_INFINITY) <= 15 &&
          (sample?.p95_ms ?? Number.POSITIVE_INFINITY) <= 60,
      );
      expect(sample?.ok).toBe(sample?.budget_ok === true && sample?.regression_ok === true);
      expect(report.ok).toBe(sample?.ok);
      expect(result.status).toBe(report.ok ? 0 : 1);
      // Local artifacts must never leak host identity or workspace paths.
      expect(result.stdout).not.toContain(home);
      expect(result.stdout).not.toContain(hostname());
      expect(result.stdout).not.toContain(tmpdir());
    });
  }, 30_000);

  it("bench checkpoint rejects an unknown mode with a structured error", () => {
    withHome((home) => {
      const result = runCli(
        ["bench", "checkpoint", "--files", "5", "--mode", "nope", "--json"],
        home,
      );
      expect(result.status).toBe(1);
      const body = JSON.parse(result.stdout) as { ok: boolean; error: { code: string } };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe("INVALID_REQUEST");
    });
  });
});
