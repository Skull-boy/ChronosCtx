import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
});
