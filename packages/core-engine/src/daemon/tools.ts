import {
  BUDGETS,
  ChronosError,
  type EnforcementTier,
  type SourceSurface,
} from "@chronos-ctx/shared-types";
import { z } from "zod";
import { CapsuleService } from "../capsule/export.js";
import type { Engine } from "../engine.js";
import { BootService } from "../paging/boot.js";
import { PageInService } from "../paging/page-in.js";
import { getProjectById, type Project } from "../repositories/projects.js";
import type { ConstraintEvidenceInput } from "../services/constraints.js";

/**
 * One dispatcher for every tool, independent of transport (roadmap §3.4).
 *
 * HTTP and the Phase 1 IPC transport both validate through these schemas and
 * call `dispatchTool`; a second copy of the request contract would be a second
 * contract. `source_surface` and `tier` are deliberately absent from every
 * schema: they are authenticated by the daemon and supplied in `ToolContext`,
 * never by the model.
 */

const projectId = z.string().min(1).max(128);
const branchName = z.string().min(1).max(128);

export const TOOL_SCHEMAS = {
  context_boot: z
    .object({
      project_id: projectId,
      branch: branchName.optional(),
      max_tokens: z.number().int().min(50).max(BUDGETS.boot.hard).optional(),
      include_summaries: z.boolean().optional(),
    })
    .strict(),

  context_page_in: z
    .object({
      project_id: projectId,
      branch: branchName.optional(),
      paths: z.array(z.string().min(1).max(512)).min(1).max(12),
      max_tokens: z.number().int().min(50).max(BUDGETS.page_in.hard).optional(),
      include_negative_constraints: z.boolean().optional(),
      format: z.enum(["markdown", "json"]).optional(),
    })
    .strict(),

  context_capsule: z
    .object({
      project_id: projectId,
      branch: branchName.optional(),
      checkpoint_id: z.string().min(1).max(128).optional(),
      max_tokens: z.number().int().min(150).max(BUDGETS.capsule.hard).optional(),
      objective: z.string().max(2000).nullable().optional(),
    })
    .strict(),

  context_commit: z
    .object({
      project_id: projectId,
      branch: branchName.optional(),
      path: z.string().min(1).max(512),
      title: z.string().min(1).max(120),
      summary: z.string().min(1).max(200),
      content: z.string().min(1).max(200_000),
      status: z.enum(["unverified", "verified", "deprecated"]).optional(),
      expected_version: z.number().int().min(0).optional(),
      verification_event_id: z.string().min(1).max(128).optional(),
      from_path: z.string().min(1).max(512).optional(),
      author: z.string().min(1).max(200).optional(),
      source_ref: z.string().min(1).max(500).optional(),
    })
    .strict(),

  context_checkpoint: z
    .object({
      project_id: projectId,
      branch: branchName.optional(),
      message: z.string().min(1).max(200).optional(),
      kind: z.enum(["manual", "auto_commit", "watch_green"]).optional(),
      is_green_build: z.boolean().optional(),
    })
    .strict(),

  context_fork: z
    .object({
      project_id: projectId,
      branch: branchName,
      from_branch: branchName.optional(),
      from_checkpoint_id: z.string().min(1).max(128).optional(),
    })
    .strict(),

  context_flag_dead_end: z
    .object({
      project_id: projectId,
      branch: branchName.nullable().optional(),
      node_path: z.string().min(1).max(512).optional(),
      failed_approach: z.string().min(3).max(500),
      failure_reason: z.string().min(3).max(2000),
      evidence: z
        .object({
          command: z.string().max(2000).optional(),
          exit_code: z.number().int().optional(),
          log_hash: z.string().max(200).optional(),
          urls: z.array(z.string().min(1).max(2000)).max(5).optional(),
        })
        .strict()
        .optional(),
      evidence_kind: z
        .enum(["agent_reported", "test_failure", "build_failure", "user_reported", "incident"])
        .optional(),
      severity: z.enum(["caution", "blocking"]).optional(),
      from_checkpoint_id: z.string().min(1).max(128).optional(),
    })
    .strict(),
} as const;

export type ToolName = keyof typeof TOOL_SCHEMAS;

export type ToolScope = "read" | "write";

export const TOOL_SCOPES: Readonly<Record<ToolName, ToolScope>> = {
  context_boot: "read",
  context_page_in: "read",
  context_capsule: "read",
  context_commit: "write",
  context_checkpoint: "write",
  context_fork: "write",
  context_flag_dead_end: "write",
};

export const TOOL_SUMMARIES: Readonly<Record<ToolName, string>> = {
  context_boot: "Bounded project index: objective, counts, groups, constraints.",
  context_page_in: "Page in node detail within a token budget, with status and freshness.",
  context_capsule: "Export a deterministic resume capsule for a checkpoint.",
  context_commit: "Write a versioned node. Verified requires evidence; any text edit demotes.",
  context_checkpoint: "Atomically snapshot reasoning state and the workspace tree.",
  context_fork: "Create a hypothesis branch sharing the project version sequence.",
  context_flag_dead_end: "Record a failed approach so it is not retried.",
};

export interface ToolContext {
  engine: Engine;
  /** Authenticated transport surface; never read from tool params. */
  surface: SourceSurface;
  /** Authenticated enforcement tier; never read from tool params. */
  tier: EnforcementTier;
  daemon: { version: string; pid: number };
}

function parseParams<T>(schema: z.ZodType<T>, name: ToolName, params: unknown): T {
  const result = schema.safeParse(params);
  if (!result.success) {
    throw new ChronosError("INVALID_REQUEST", `invalid params for ${name}`, {
      details: { tool: name, issues: result.error.issues },
    });
  }
  return result.data;
}

function mapEvidence(
  evidence:
    | {
        command?: string | undefined;
        exit_code?: number | undefined;
        log_hash?: string | undefined;
        urls?: string[] | undefined;
      }
    | undefined,
): ConstraintEvidenceInput | undefined {
  if (evidence === undefined) return undefined;
  return {
    ...(evidence.command === undefined ? {} : { command: evidence.command }),
    ...(evidence.exit_code === undefined ? {} : { exit_code: evidence.exit_code }),
    ...(evidence.log_hash === undefined ? {} : { log_hash: evidence.log_hash }),
    ...(evidence.urls === undefined ? {} : { urls: evidence.urls }),
  };
}

async function requireProject(ctx: ToolContext, id: string): Promise<Project> {
  const project = await getProjectById(ctx.engine.db, id);
  if (project === null) {
    throw new ChronosError("PROJECT_NOT_FOUND", `project ${id} does not exist`, {
      details: { project_id: id },
    });
  }
  return project;
}

/**
 * Validate and execute one tool call. Errors are `ChronosError`s so every
 * transport maps them identically.
 */
export async function dispatchTool(
  name: string,
  params: unknown,
  ctx: ToolContext,
): Promise<object> {
  switch (name) {
    case "context_boot": {
      const body = parseParams(TOOL_SCHEMAS.context_boot, name, params);
      const boot = new BootService({ db: ctx.engine.db });
      return boot.boot({
        projectId: body.project_id,
        ...(body.branch === undefined ? {} : { branch: body.branch }),
        ...(body.max_tokens === undefined ? {} : { maxTokens: body.max_tokens }),
        includeSummaries: body.include_summaries ?? false,
        surface: ctx.surface,
        tier: ctx.tier,
        daemon: ctx.daemon,
      });
    }

    case "context_page_in": {
      const body = parseParams(TOOL_SCHEMAS.context_page_in, name, params);
      const pager = new PageInService({ db: ctx.engine.db });
      return pager.pageIn({
        projectId: body.project_id,
        paths: body.paths,
        ...(body.branch === undefined ? {} : { branch: body.branch }),
        ...(body.max_tokens === undefined ? {} : { maxTokens: body.max_tokens }),
        includeNegativeConstraints: body.include_negative_constraints ?? true,
        format: body.format ?? "markdown",
        surface: ctx.surface,
        tier: ctx.tier,
        daemon: ctx.daemon,
      });
    }

    case "context_capsule": {
      const body = parseParams(TOOL_SCHEMAS.context_capsule, name, params);
      const capsule = new CapsuleService({ db: ctx.engine.db });
      return capsule.export({
        projectId: body.project_id,
        ...(body.branch === undefined ? {} : { branch: body.branch }),
        ...(body.checkpoint_id === undefined ? {} : { checkpointId: body.checkpoint_id }),
        ...(body.max_tokens === undefined ? {} : { maxTokens: body.max_tokens }),
        ...(body.objective === undefined ? {} : { objective: body.objective }),
      });
    }

    case "context_commit": {
      const body = parseParams(TOOL_SCHEMAS.context_commit, name, params);
      const project = await requireProject(ctx, body.project_id);
      return ctx.engine.commit.commit({
        projectId: project.id,
        branch: body.branch ?? project.defaultBranch,
        path: body.path,
        title: body.title,
        summary: body.summary,
        content: body.content,
        sourceSurface: ctx.surface,
        ...(body.status === undefined ? {} : { requestedStatus: body.status }),
        ...(body.expected_version === undefined ? {} : { expectedVersion: body.expected_version }),
        ...(body.verification_event_id === undefined
          ? {}
          : { verificationEventId: body.verification_event_id }),
        ...(body.from_path === undefined ? {} : { fromPath: body.from_path }),
        ...(body.author === undefined ? {} : { author: body.author }),
        ...(body.source_ref === undefined ? {} : { sourceRef: body.source_ref }),
      });
    }

    case "context_checkpoint": {
      const body = parseParams(TOOL_SCHEMAS.context_checkpoint, name, params);
      const project = await requireProject(ctx, body.project_id);
      return ctx.engine.checkpoints.createStateOnly({
        projectId: project.id,
        branch: body.branch ?? project.defaultBranch,
        ...(body.message === undefined ? {} : { message: body.message }),
        ...(body.kind === undefined ? {} : { kind: body.kind }),
        isGreenBuild: body.is_green_build ?? false,
        authorSurface: ctx.surface,
      });
    }

    case "context_fork": {
      const body = parseParams(TOOL_SCHEMAS.context_fork, name, params);
      const project = await requireProject(ctx, body.project_id);
      const branch = await ctx.engine.projects.fork(project.id, body.branch, {
        ...(body.from_branch === undefined ? {} : { fromBranch: body.from_branch }),
        ...(body.from_checkpoint_id === undefined
          ? {}
          : { fromCheckpointId: body.from_checkpoint_id }),
      });
      return { branch };
    }

    case "context_flag_dead_end": {
      const body = parseParams(TOOL_SCHEMAS.context_flag_dead_end, name, params);
      const project = await requireProject(ctx, body.project_id);
      const branch = body.branch === null ? null : (body.branch ?? project.defaultBranch);
      const evidence = mapEvidence(body.evidence);
      return ctx.engine.constraints.flagDeadEnd({
        projectId: project.id,
        branch,
        ...(body.node_path === undefined ? {} : { nodePath: body.node_path }),
        failedApproach: body.failed_approach,
        failureReason: body.failure_reason,
        ...(evidence === undefined ? {} : { evidence }),
        ...(body.evidence_kind === undefined ? {} : { evidenceKind: body.evidence_kind }),
        ...(body.severity === undefined ? {} : { severity: body.severity }),
        ...(body.from_checkpoint_id === undefined
          ? {}
          : { fromCheckpointId: body.from_checkpoint_id }),
        sourceSurface: ctx.surface,
      });
    }

    default:
      throw new ChronosError("INVALID_REQUEST", `unknown tool "${name}"`, {
        details: { tool: name, available: Object.keys(TOOL_SCHEMAS) },
      });
  }
}
