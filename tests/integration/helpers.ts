import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CommitResult,
  type Engine,
  insertVerificationEvent,
  openEngine,
  type VerificationEvent,
  type VerificationKind,
} from "@chronos-ctx/core-engine";
import { type Clock, createIdGenerator, type SourceSurface } from "@chronos-ctx/shared-types";

/**
 * Shared harness for the cross-package integration suite (roadmap §1.10).
 *
 * Every test gets a real on-disk libSQL database, a real engine composition
 * root, and a frozen clock plus deterministic ULIDs. Nothing is mocked: the
 * point of these tests is that storage, the epistemic gate, the pager, the
 * capsule and the daemon agree with each other.
 */

export class FixedClock implements Clock {
  public t: number;

  public constructor(start = Date.UTC(2026, 0, 1)) {
    this.t = start;
  }

  public now(): number {
    this.t += 10;
    return this.t;
  }
}

export interface Harness {
  home: string;
  engine: Engine;
  clock: FixedClock;
  projectId: string;
  slug: string;
  close(): void;
}

export interface HarnessOptions {
  slug?: string;
  objective?: string | null;
  defaultBranch?: string;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), "chronos-integration-"));
  const clock = new FixedClock();
  const ids = createIdGenerator({ clock, deterministic: true });
  const engine = await openEngine({ home, clock, ids });
  const slug = options.slug ?? "integration";
  const created = await engine.projects.create({
    slug,
    name: "Integration Fixture",
    activeObjective:
      options.objective === undefined
        ? "Ship a rate limiter that degrades honestly when Redis is unavailable."
        : options.objective,
    ...(options.defaultBranch === undefined ? {} : { defaultBranch: options.defaultBranch }),
  });

  return {
    home,
    engine,
    clock,
    projectId: created.project.id,
    slug,
    close(): void {
      engine.close();
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows can hold a WAL handle for a moment after close.
      }
    },
  };
}

export interface CommitNodeInput {
  path: string;
  title?: string;
  summary?: string;
  content?: string;
  branch?: string;
  sourceSurface?: SourceSurface;
  requestedStatus?: "unverified" | "verified" | "deprecated";
  verificationEventId?: string | null;
  expectedVersion?: number;
  fromPath?: string;
  allowAgentOverride?: boolean;
  author?: string;
}

export async function commitNode(harness: Harness, input: CommitNodeInput): Promise<CommitResult> {
  const title = input.title ?? input.path;
  const summary = input.summary ?? `Summary for ${input.path}`;
  const content = input.content ?? `Content for ${input.path}.`;
  return harness.engine.commit.commit({
    projectId: harness.projectId,
    branch: input.branch ?? "main",
    path: input.path,
    title,
    summary,
    content,
    sourceSurface: input.sourceSurface ?? "cli",
    ...(input.requestedStatus === undefined ? {} : { requestedStatus: input.requestedStatus }),
    ...(input.verificationEventId === undefined
      ? {}
      : { verificationEventId: input.verificationEventId }),
    ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
    ...(input.fromPath === undefined ? {} : { fromPath: input.fromPath }),
    ...(input.allowAgentOverride === undefined
      ? {}
      : { allowAgentOverride: input.allowAgentOverride }),
    ...(input.author === undefined ? {} : { author: input.author }),
  });
}

export interface AddEvidenceInput {
  kind?: VerificationKind;
  exitCode?: number | null;
  coveredPaths?: string[];
  treeHash?: string | null;
  now?: number;
  command?: string;
  projectId?: string;
}

export async function addEvidence(
  harness: Harness,
  input: AddEvidenceInput = {},
): Promise<VerificationEvent> {
  return insertVerificationEvent(harness.engine.db, {
    id: harness.engine.ids.id("vev"),
    projectId: input.projectId ?? harness.projectId,
    kind: input.kind ?? "test_pass",
    exitCode: input.exitCode === undefined ? 0 : input.exitCode,
    coveredPaths: input.coveredPaths ?? [],
    treeHash: input.treeHash === undefined ? "tree:integration" : input.treeHash,
    now: input.now ?? harness.clock.now(),
    ...(input.command === undefined ? {} : { command: input.command }),
  });
}

export async function checkpoint(
  harness: Harness,
  branch = "main",
  message = "checkpoint",
  isGreenBuild = false,
) {
  return harness.engine.checkpoints.createStateOnly({
    projectId: harness.projectId,
    branch,
    message,
    isGreenBuild,
    authorSurface: "cli",
  });
}

export async function scalar(
  harness: Harness,
  sql: string,
  args: Array<string | number | null> = [],
): Promise<number> {
  const result = await harness.engine.db.execute({ sql, args });
  return Number(result.rows[0]?.n ?? 0);
}
