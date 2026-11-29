import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChronosError, type Clock, createIdGenerator } from "@chronos-ctx/shared-types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../db/client.js";
import { migrate } from "../db/migrate.js";
import { type Engine, openEngine } from "../engine.js";
import { dispatchTool, type ToolContext } from "./tools.js";

class TestClock implements Clock {
  public t = Date.UTC(2026, 0, 1);

  public now(): number {
    this.t += 10;
    return this.t;
  }
}

const MISSING_PROJECT = "prj_00000000000000000000000000";

let dir: string | undefined;
let db: Database | undefined;
let engine: Engine;
let projectId: string;
let ctx: ToolContext;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "chronos-tools-"));
  db = await openDatabase({ file: join(dir, "chronos.db") });
  await migrate(db);
  const clock = new TestClock();
  const ids = createIdGenerator({ clock, deterministic: true });
  engine = await openEngine({ database: db, clock, ids, migrate: false });
  projectId = (await engine.projects.create({ slug: "tools", name: "Tools" })).project.id;
  ctx = {
    engine,
    surface: "extension",
    tier: "T2",
    daemon: { version: "test", pid: 7 },
  };
});

afterEach(() => {
  engine?.close();
  db?.close();
  db = undefined;
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows can hold a WAL handle briefly.
    }
  }
  dir = undefined;
});

async function rejection(promise: Promise<unknown>): Promise<ChronosError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ChronosError);
  return error as ChronosError;
}

function commitBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project_id: projectId,
    path: "auth/spec",
    title: "Auth spec",
    summary: "Tokens are scoped",
    content: "Bearer tokens are scoped.",
    ...overrides,
  };
}

describe("shared tool dispatcher", () => {
  it("rejects an unknown tool without pretending context_rewind exists", async () => {
    const error = await rejection(dispatchTool("context_rewind", { project_id: projectId }, ctx));
    expect(error.code).toBe("INVALID_REQUEST");
    expect(error.details?.tool).toBe("context_rewind");
  });

  it("rejects a body that does not match the tool schema", async () => {
    const error = await rejection(
      dispatchTool("context_commit", { project_id: projectId, path: "auth/spec" }, ctx),
    );
    expect(error.code).toBe("INVALID_REQUEST");
    expect(error.details?.tool).toBe("context_commit");
    expect(Array.isArray(error.details?.issues)).toBe(true);
  });

  it("refuses a body-declared surface or tier", async () => {
    const surface = await rejection(
      dispatchTool("context_commit", commitBody({ source_surface: "gemini-web" }), ctx),
    );
    expect(surface.code).toBe("INVALID_REQUEST");

    const tier = await rejection(dispatchTool("context_commit", commitBody({ tier: "web" }), ctx));
    expect(tier.code).toBe("INVALID_REQUEST");
    expect(await engine.projects.list()).toHaveLength(1);
  });

  it("reports a missing project consistently for every write tool", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      [
        "context_commit",
        {
          project_id: MISSING_PROJECT,
          path: "a/b",
          title: "A",
          summary: "B",
          content: "C",
        },
      ],
      ["context_checkpoint", { project_id: MISSING_PROJECT }],
      ["context_fork", { project_id: MISSING_PROJECT, branch: "side" }],
      [
        "context_flag_dead_end",
        {
          project_id: MISSING_PROJECT,
          failed_approach: "Use a global mutex",
          failure_reason: "It deadlocks",
        },
      ],
    ];

    for (const [name, params] of cases) {
      const error = await rejection(dispatchTool(name, params, ctx));
      expect(error.code).toBe("PROJECT_NOT_FOUND");
      expect(error.details?.project_id).toBe(MISSING_PROJECT);
    }
  });

  it("stamps the authenticated surface and tier onto boot", async () => {
    const result = (await dispatchTool("context_boot", { project_id: projectId }, ctx)) as {
      branch: string;
      envelope: { surface: string; tier: string };
    };

    expect(result.branch).toBe("main");
    expect(result.envelope.surface).toBe("extension");
    expect(result.envelope.tier).toBe("T2");
  });

  it("stamps the authenticated surface onto a committed version", async () => {
    const result = (await dispatchTool("context_commit", commitBody(), ctx)) as {
      version: number;
      status: string;
      versionId: string;
    };
    expect(result.version).toBe(1);
    expect(result.status).toBe("unverified");

    const stored = await (db as Database).execute({
      sql: "SELECT source_surface FROM node_versions WHERE version_id = ?",
      args: [result.versionId],
    });
    expect(stored.rows[0]?.source_surface).toBe("extension");
  });

  it("honours is_green_build when creating a state checkpoint", async () => {
    const first = (await dispatchTool(
      "context_checkpoint",
      { project_id: projectId, is_green_build: true },
      ctx,
    )) as { checkpoint: { isGreenBuild: boolean }; deduped: boolean };
    expect(first.checkpoint.isGreenBuild).toBe(true);
    expect(first.deduped).toBe(false);

    const second = (await dispatchTool("context_checkpoint", { project_id: projectId }, ctx)) as {
      deduped: boolean;
    };
    expect(second.deduped).toBe(true);
  });

  it("creates a logical fork with base metadata", async () => {
    const result = (await dispatchTool(
      "context_fork",
      { project_id: projectId, branch: "side" },
      ctx,
    )) as { branch: { name: string; baseBranch: string | null } };

    expect(result.branch.name).toBe("side");
    expect(result.branch.baseBranch).toBe("main");
  });

  it("routes dead-end writes through the evidence gate", async () => {
    const result = (await dispatchTool(
      "context_flag_dead_end",
      {
        project_id: projectId,
        failed_approach: "Use jose@4 on Edge",
        failure_reason: "The runtime rejects the crypto import",
        severity: "blocking",
      },
      ctx,
    )) as {
      severity: string;
      occurrences: number;
      warnings: Array<{ code: string }>;
    };

    expect(result.severity).toBe("caution");
    expect(result.occurrences).toBe(1);
    expect(result.warnings[0]?.code).toBe("CONSTRAINT_DOWNGRADED");
  });
});
