import { rmSync } from "node:fs";
import {
  type InitShadowRepoResult,
  initShadowRepo,
  inspectShadowRepo,
  type MoveShadowRepoResult,
  moveShadowRepo,
  type ObjectStoreMode,
  type ShadowRepoInspection,
  type ShadowRepoLocation,
  shadowRepoLocation,
} from "@chronos-ctx/shadow-git";
import { ChronosError, type Clock } from "@chronos-ctx/shared-types";
import type { Database } from "../db/client.js";
import { nullableInteger } from "../db/rows.js";
import {
  getProjectById,
  listProjects,
  type ObjectStore,
  type Project,
  setObjectStore,
} from "../repositories/projects.js";

/**
 * Workspace/shadow-store policy (roadmap §2.1, ADR-0004).
 *
 * `shadow-git` owns git mechanics; this service owns the database and the
 * policy around them: a project store is created with the project, relinked
 * only while the project is idle, and repaired explicitly by doctor. No method
 * here writes to the user's `.git`.
 */

export interface ShadowServiceOptions {
  db: Database;
  home: string;
  clock: Clock;
}

export interface ShadowRepoStatus {
  project_id: string;
  slug: string;
  configured: boolean;
  mode: ObjectStore | null;
  workspace: string | null;
  git_dir: string | null;
  object_store_dir: string | null;
  present: boolean;
  ok: boolean;
  reason: string | null;
  alternates: string | null;
  inspection: ShadowRepoInspection | null;
}

export interface RelinkResult {
  project: Project;
  moved: boolean;
  from: ShadowRepoLocation;
  to: ShadowRepoLocation;
  alternates: boolean;
}

export interface ShadowDoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export class ShadowService {
  private readonly db: Database;
  private readonly home: string;
  private readonly clock: Clock;

  public constructor(options: ShadowServiceOptions) {
    this.db = options.db;
    this.home = options.home;
    this.clock = options.clock;
  }

  public location(project: Project): ShadowRepoLocation | null {
    if (project.workspaceRoot === null) return null;
    return shadowRepoLocation({
      home: this.home,
      workspace: project.workspaceRoot,
      projectId: project.id,
      objectStore: project.objectStore,
    });
  }

  /** Called by project creation, before the row exists. */
  public bootstrap(input: {
    projectId: string;
    workspace: string;
    objectStore: ObjectStore;
  }): InitShadowRepoResult {
    return initShadowRepo({
      home: this.home,
      workspace: input.workspace,
      projectId: input.projectId,
      objectStore: input.objectStore,
    });
  }

  /** Undo a bootstrap that never became a project row. */
  public discard(input: { projectId: string; workspace: string; objectStore: ObjectStore }): void {
    const location = shadowRepoLocation({
      home: this.home,
      workspace: input.workspace,
      projectId: input.projectId,
      objectStore: input.objectStore,
    });
    rmSync(location.object_store_dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }

  public async status(projectId: string): Promise<ShadowRepoStatus> {
    const project = await getProjectById(this.db, projectId);
    if (project === null) {
      throw new ChronosError("PROJECT_NOT_FOUND", `project ${projectId} does not exist`);
    }
    const location = this.location(project);
    if (location === null) {
      return {
        project_id: project.id,
        slug: project.slug,
        configured: false,
        mode: null,
        workspace: null,
        git_dir: null,
        object_store_dir: null,
        present: false,
        ok: true,
        reason: null,
        alternates: null,
        inspection: null,
      };
    }
    const inspection = inspectShadowRepo(location);
    return {
      project_id: project.id,
      slug: project.slug,
      configured: true,
      mode: project.objectStore,
      workspace: project.workspaceRoot,
      git_dir: location.git_dir,
      object_store_dir: location.object_store_dir,
      present: inspection.present,
      ok: inspection.ok,
      reason: inspection.reason,
      alternates: inspection.alternates,
      inspection,
    };
  }

  /**
   * Move the object store. A live session or a write lease means another
   * process may be holding the index or objects, so the move is refused with
   * PROJECT_BUSY instead of racing it.
   */
  public async relink(projectId: string, mode: ObjectStoreMode): Promise<RelinkResult> {
    const project = await getProjectById(this.db, projectId);
    if (project === null) {
      throw new ChronosError("PROJECT_NOT_FOUND", `project ${projectId} does not exist`);
    }
    if (project.workspaceRoot === null) {
      throw new ChronosError(
        "INVALID_REQUEST",
        `project "${project.slug}" has no workspace root; there is no object store to relink`,
      );
    }

    const now = this.clock.now();
    await this.assertIdle(projectId, now);

    const from = shadowRepoLocation({
      home: this.home,
      workspace: project.workspaceRoot,
      projectId: project.id,
      objectStore: project.objectStore,
    });
    const to = shadowRepoLocation({
      home: this.home,
      workspace: project.workspaceRoot,
      projectId: project.id,
      objectStore: mode,
    });
    if (project.objectStore === mode) {
      return {
        project,
        moved: false,
        from,
        to,
        alternates: inspectShadowRepo(from).alternates !== null,
      };
    }

    const moved: MoveShadowRepoResult = moveShadowRepo({ from, to });
    try {
      await setObjectStore(this.db, project.id, mode, now);
    } catch (error) {
      // The database is the source of truth; if it cannot record the move,
      // put the object store back where the old row points.
      moveShadowRepo({ from: to, to: from });
      throw error;
    }

    const updated = await getProjectById(this.db, project.id);
    if (updated === null) {
      throw new ChronosError("INTERNAL", `project ${project.id} disappeared during relink`);
    }
    return {
      project: updated,
      moved: moved.moved,
      from,
      to,
      alternates: moved.alternates,
    };
  }

  public async repair(projectId: string): Promise<InitShadowRepoResult> {
    const project = await getProjectById(this.db, projectId);
    if (project === null) {
      throw new ChronosError("PROJECT_NOT_FOUND", `project ${projectId} does not exist`);
    }
    if (project.workspaceRoot === null) {
      throw new ChronosError(
        "INVALID_REQUEST",
        `project "${project.slug}" has no workspace root; there is no shadow repository to repair`,
      );
    }
    return initShadowRepo({
      home: this.home,
      workspace: project.workspaceRoot,
      projectId: project.id,
      objectStore: project.objectStore,
      repair: true,
    });
  }

  /** Doctor projects this check; repair is opt-in and never implicit. */
  public async doctorCheck(repair: boolean): Promise<ShadowDoctorCheck> {
    const projects = (await listProjects(this.db)).filter(
      (project) => project.workspaceRoot !== null,
    );
    if (projects.length === 0) {
      return { name: "shadow_repositories", ok: true, detail: "no workspace projects" };
    }

    const problems: string[] = [];
    let repaired = 0;
    for (const project of projects) {
      const status = await this.status(project.id);
      if (status.ok) continue;
      if (!repair) {
        problems.push(`${project.slug}: ${status.reason ?? "not usable"}`);
        continue;
      }
      try {
        const result = await this.repair(project.id);
        if (result.created || result.repaired) repaired += 1;
      } catch (error) {
        problems.push(
          `${project.slug}: repair failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (problems.length > 0) {
      return { name: "shadow_repositories", ok: false, detail: problems.join("; ") };
    }
    const suffix = repaired === 0 ? "" : `, repaired ${repaired}`;
    return {
      name: "shadow_repositories",
      ok: true,
      detail: `${projects.length} shadow repositories healthy${suffix}`,
    };
  }

  private async assertIdle(projectId: string, now: number): Promise<void> {
    const sessions = await this.db.execute({
      sql: "SELECT count(*) AS n FROM agent_sessions WHERE project_id = ? AND ended_at IS NULL",
      args: [projectId],
    });
    const sessionRow = sessions.rows[0];
    const liveSessions = sessionRow === undefined ? 0 : (nullableInteger(sessionRow, "n") ?? 0);
    if (liveSessions > 0) {
      throw new ChronosError(
        "PROJECT_BUSY",
        `project ${projectId} has ${liveSessions} live agent session(s); relink refused`,
        { details: { live_sessions: liveSessions }, retriable: false },
      );
    }

    const leases = await this.db.execute({
      sql: `SELECT count(*) AS n FROM branches
            WHERE project_id = ? AND write_lease_until IS NOT NULL AND write_lease_until > ?`,
      args: [projectId, now],
    });
    const leaseRow = leases.rows[0];
    const activeLeases = leaseRow === undefined ? 0 : (nullableInteger(leaseRow, "n") ?? 0);
    if (activeLeases > 0) {
      throw new ChronosError(
        "PROJECT_BUSY",
        `project ${projectId} has ${activeLeases} active write lease(s); relink refused`,
        { details: { active_leases: activeLeases }, retriable: false },
      );
    }
  }
}
