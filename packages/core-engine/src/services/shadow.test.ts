import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChronosError } from "@chronos-ctx/shared-types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Engine, openEngine } from "../engine.js";

let home: string;
let workspace: string;
let engine: Engine;

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

beforeEach(async () => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "chronos-shadow-home-")));
  workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "chronos-shadow-ws-")));
  git(workspace, ["init", "--quiet"]);
  engine = await openEngine({ home });
});

afterEach(() => {
  engine.close();
  for (const dir of [home, workspace]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows can hold a WAL handle briefly after the engine closes.
    }
  }
});

async function createProject(slug = "shadow"): Promise<string> {
  const created = await engine.projects.create({
    slug,
    name: "Shadow Fixture",
    workspaceRoot: workspace,
  });
  return created.project.id;
}

describe("shadow service", () => {
  it("bootstraps a home-mode shadow repository with the project", async () => {
    const projectId = await createProject();
    const status = await engine.shadow.status(projectId);

    expect(status.configured).toBe(true);
    expect(status.ok).toBe(true);
    expect(status.mode).toBe("home");
    expect(status.git_dir).toBe(join(home, "objects", projectId, "shadow.git"));
    expect(existsSync(join(home, "objects", projectId, "shadow.git", "HEAD"))).toBe(true);
    expect(status.alternates).toBe(join(workspace, ".git", "objects"));
  });

  it("leaves no project row when workspace bootstrap is refused", async () => {
    const synced = join(home, "Dropbox", "project");
    mkdirSync(synced, { recursive: true });

    await expect(
      engine.projects.create({ slug: "synced", name: "Synced", workspaceRoot: synced }),
    ).rejects.toMatchObject({ code: "UNSAFE_FILESYSTEM" });
    expect(await engine.projects.list()).toHaveLength(0);
  });

  it("relinks home to portable and back", async () => {
    const projectId = await createProject();

    const portable = await engine.shadow.relink(projectId, "portable");
    expect(portable.moved).toBe(true);
    expect(portable.project.objectStore).toBe("portable");
    expect(existsSync(join(workspace, ".chronos", "objects", "shadow.git", "HEAD"))).toBe(true);
    expect(existsSync(join(home, "objects", projectId))).toBe(false);

    const status = await engine.shadow.status(projectId);
    expect(status.mode).toBe("portable");
    expect(status.ok).toBe(true);

    const back = await engine.shadow.relink(projectId, "home");
    expect(back.moved).toBe(true);
    expect(back.project.objectStore).toBe("home");
    expect(existsSync(join(home, "objects", projectId, "shadow.git", "HEAD"))).toBe(true);
    expect(existsSync(join(workspace, ".chronos", "objects"))).toBe(false);
  });

  it("is a no-op when relinking to the current mode", async () => {
    const projectId = await createProject();
    const result = await engine.shadow.relink(projectId, "home");
    expect(result.moved).toBe(false);
    expect(result.project.objectStore).toBe("home");
  });

  it("refuses relink while an agent session is live", async () => {
    const projectId = await createProject();
    await engine.db.execute({
      sql: `INSERT INTO agent_sessions
              (id, project_id, branch, surface, started_at, heartbeat_at, ended_at)
            VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      args: ["ses_live", projectId, "main", "cli", 1, 1],
    });

    await expect(engine.shadow.relink(projectId, "portable")).rejects.toMatchObject({
      code: "PROJECT_BUSY",
    });
    expect(existsSync(join(workspace, ".chronos", "objects"))).toBe(false);

    await engine.db.execute({ sql: "DELETE FROM agent_sessions WHERE id = ?", args: ["ses_live"] });
    await expect(engine.shadow.relink(projectId, "portable")).resolves.toMatchObject({
      moved: true,
    });
  });

  it("refuses relink while a write lease is active", async () => {
    const projectId = await createProject();
    const until = Date.now() + 60_000;
    await engine.db.execute({
      sql: "UPDATE branches SET write_lease_until = ? WHERE project_id = ?",
      args: [until, projectId],
    });

    await expect(engine.shadow.relink(projectId, "portable")).rejects.toMatchObject({
      code: "PROJECT_BUSY",
    });
    expect(existsSync(join(workspace, ".chronos", "objects"))).toBe(false);

    await engine.db.execute({
      sql: "UPDATE branches SET write_lease_until = NULL WHERE project_id = ?",
      args: [projectId],
    });
    await expect(engine.shadow.relink(projectId, "portable")).resolves.toMatchObject({
      moved: true,
    });
  });

  it("repairs a corrupt store through doctor, never implicitly", async () => {
    const projectId = await createProject();
    const status = await engine.shadow.status(projectId);
    const gitDir = status.git_dir;
    if (gitDir === null) throw new Error("expected a shadow git dir");
    rmSync(join(gitDir, "HEAD"));

    const unhealthy = await engine.shadow.doctorCheck(false);
    expect(unhealthy.ok).toBe(false);
    expect(unhealthy.detail).toContain("shadow");

    const repaired = await engine.shadow.repair(projectId);
    expect(repaired.repaired).toBe(true);
    expect((await engine.shadow.status(projectId)).ok).toBe(true);
  });

  it("reports no workspace projects as a green doctor check", async () => {
    await engine.projects.create({ slug: "plain", name: "Plain" });
    const check = await engine.shadow.doctorCheck(false);
    expect(check).toEqual({
      name: "shadow_repositories",
      ok: true,
      detail: "no workspace projects",
    });
  });

  it("rejects relink for a project without a workspace", async () => {
    const created = await engine.projects.create({ slug: "plain", name: "Plain" });
    await expect(engine.shadow.relink(created.project.id, "portable")).rejects.toBeInstanceOf(
      ChronosError,
    );
  });
});
