import { ChronosError } from "@chronos-ctx/shared-types";
import type { Row } from "@libsql/client";
import { sha256Hex } from "../content/hash.js";
import { integer, nullableInteger, nullableText, text } from "../db/rows.js";
import type { Sql } from "../db/sql.js";

export type ConstraintSeverity = "blocking" | "caution";
export type ConstraintEvidenceKind =
  | "agent_reported"
  | "test_failure"
  | "build_failure"
  | "user_reported"
  | "incident";
export type ConstraintStatus = "active" | "superseded" | "resolved";

export interface NegativeConstraint {
  id: string;
  projectId: string;
  branch: string | null;
  nodePath: string | null;
  failedApproach: string;
  failureReason: string;
  evidenceKind: ConstraintEvidenceKind;
  severity: ConstraintSeverity;
  occurrences: number;
  promotedBy: string | null;
  promotedAt: number | null;
  reviewAfter: number | null;
  status: ConstraintStatus;
  createdAt: number;
  updatedAt: number;
}

export interface ConstraintStats {
  active: number;
  blocking: number;
}

function toConstraint(row: Row): NegativeConstraint {
  return {
    id: text(row, "id"),
    projectId: text(row, "project_id"),
    branch: nullableText(row, "branch"),
    nodePath: nullableText(row, "node_path"),
    failedApproach: text(row, "failed_approach"),
    failureReason: text(row, "failure_reason"),
    evidenceKind: text(row, "evidence_kind") as ConstraintEvidenceKind,
    severity: text(row, "severity") as ConstraintSeverity,
    occurrences: integer(row, "occurrences"),
    promotedBy: nullableText(row, "promoted_by"),
    promotedAt: nullableInteger(row, "promoted_at"),
    reviewAfter: nullableInteger(row, "review_after"),
    status: text(row, "status") as ConstraintStatus,
    createdAt: integer(row, "created_at"),
    updatedAt: integer(row, "updated_at"),
  };
}

const SELECT = `SELECT id, project_id, branch, node_path, failed_approach, failure_reason,
                       evidence_kind, severity, occurrences, promoted_by, promoted_at,
                       review_after, status, created_at, updated_at
                FROM negative_constraints`;

/**
 * Dedupe is an identity, so it is computed in exactly one place. Case and
 * whitespace are collapsed because "Do not use jose" and "do  not USE jose"
 * are the same dead end; `branch` and `node_path` are not, because the same
 * approach observed on another branch is a second observation, and the same
 * approach observed against another node is a different claim.
 */
export function normalizeFailedApproach(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

export interface ConstraintDedupeInput {
  branch: string | null;
  nodePath: string | null;
  failedApproach: string;
}

export function constraintDedupeKey(input: ConstraintDedupeInput): string {
  return sha256Hex(
    `${input.branch ?? "*"}|${input.nodePath ?? "*"}|${normalizeFailedApproach(input.failedApproach)}`,
  );
}

export interface CreateConstraintInput {
  id: string;
  projectId: string;
  branch: string | null;
  nodePath: string | null;
  failedApproach: string;
  failureReason: string;
  evidenceKind: ConstraintEvidenceKind;
  severity: ConstraintSeverity;
  evidenceJson?: string | null;
  reviewAfter?: number | null;
  fromAbortedCheckpointId?: string | null;
  fromCheckpointId?: string | null;
  sourceSurface?: string | null;
  now: number;
}

/** The unique `(project_id, dedupe_key)` index is the last line of defence. */
export async function insertConstraint(
  sql: Sql,
  input: CreateConstraintInput,
): Promise<NegativeConstraint> {
  const dedupeKey = constraintDedupeKey({
    branch: input.branch,
    nodePath: input.nodePath,
    failedApproach: input.failedApproach,
  });

  await sql.execute({
    sql: `INSERT INTO negative_constraints
            (id, project_id, branch, node_path, failed_approach, failure_reason,
             evidence_json, evidence_kind, severity, promoted_by, promoted_at,
             review_after, dedupe_key, occurrences, from_aborted_checkpoint_id,
             from_checkpoint_id, source_surface, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 1, ?, ?, ?, 'active', ?, ?)`,
    args: [
      input.id,
      input.projectId,
      input.branch,
      input.nodePath,
      input.failedApproach,
      input.failureReason,
      input.evidenceJson ?? null,
      input.evidenceKind,
      input.severity,
      input.reviewAfter ?? null,
      dedupeKey,
      input.fromAbortedCheckpointId ?? null,
      input.fromCheckpointId ?? null,
      input.sourceSurface ?? null,
      input.now,
      input.now,
    ],
  });

  const created = await getConstraintById(sql, input.id);
  if (created === null) {
    throw new ChronosError("INTERNAL", "negative constraint missing after insert");
  }
  return created;
}

export async function getConstraintById(sql: Sql, id: string): Promise<NegativeConstraint | null> {
  const result = await sql.execute({ sql: `${SELECT} WHERE id = ?`, args: [id] });
  const row = result.rows[0];
  return row === undefined ? null : toConstraint(row);
}

export async function findConstraintByDedupeKey(
  sql: Sql,
  projectId: string,
  dedupeKey: string,
): Promise<NegativeConstraint | null> {
  const result = await sql.execute({
    sql: `${SELECT} WHERE project_id = ? AND dedupe_key = ?`,
    args: [projectId, dedupeKey],
  });
  const row = result.rows[0];
  return row === undefined ? null : toConstraint(row);
}

/** A repeat observation bumps the counter and the update stamp, nothing else. */
export async function incrementConstraintOccurrences(
  sql: Sql,
  id: string,
  now: number,
): Promise<NegativeConstraint> {
  await sql.execute({
    sql: "UPDATE negative_constraints SET occurrences = occurrences + 1, updated_at = ? WHERE id = ?",
    args: [now, id],
  });
  const updated = await getConstraintById(sql, id);
  if (updated === null) {
    throw new ChronosError("INTERNAL", `constraint ${id} disappeared after increment`);
  }
  return updated;
}

/** Only the human/CI promotion path writes `blocking` on an existing row. */
export async function promoteConstraint(
  sql: Sql,
  input: { id: string; promotedBy: string; now: number },
): Promise<NegativeConstraint> {
  await sql.execute({
    sql: `UPDATE negative_constraints
             SET severity = 'blocking', promoted_by = ?, promoted_at = ?, updated_at = ?
           WHERE id = ?`,
    args: [input.promotedBy, input.now, input.now, input.id],
  });
  const updated = await getConstraintById(sql, input.id);
  if (updated === null) {
    throw new ChronosError("CONSTRAINT_NOT_FOUND", `constraint ${input.id} does not exist`);
  }
  return updated;
}

export interface ListConstraintsOptions {
  branch?: string;
  status?: ConstraintStatus;
  limit?: number;
}

/**
 * Listing for the CLI: branch filter includes project-global rows, because a
 * project-global dead end applies to every branch by definition.
 */
export async function listConstraints(
  sql: Sql,
  projectId: string,
  options: ListConstraintsOptions = {},
): Promise<NegativeConstraint[]> {
  const conditions = ["project_id = ?"];
  const args: Array<string | number> = [projectId];
  if (options.branch !== undefined) {
    conditions.push("(branch IS NULL OR branch = ?)");
    args.push(options.branch);
  }
  if (options.status !== undefined) {
    conditions.push("status = ?");
    args.push(options.status);
  }
  args.push(options.limit ?? 50);
  const result = await sql.execute({
    sql: `${SELECT}
           WHERE ${conditions.join(" AND ")}
           ORDER BY CASE severity WHEN 'blocking' THEN 0 ELSE 1 END,
                    occurrences DESC, created_at DESC, id ASC
           LIMIT ?`,
    args,
  });
  return result.rows.map(toConstraint);
}

/**
 * Constraints that apply to a path: node-scoped (including ancestors), branch
 * scoped, and project scoped. Blocking sorts first, then the most frequently
 * observed, then the newest.
 */
export async function listConstraintsForPath(
  sql: Sql,
  projectId: string,
  branch: string,
  path: string,
  limit = 10,
): Promise<NegativeConstraint[]> {
  const result = await sql.execute({
    sql: `${SELECT}
           WHERE project_id = ? AND status = 'active'
             AND (branch IS NULL OR branch = ?)
             AND (node_path IS NULL OR node_path = ? OR ? LIKE node_path || '/%')
           ORDER BY CASE severity WHEN 'blocking' THEN 0 ELSE 1 END,
                    occurrences DESC, created_at DESC
           LIMIT ?`,
    args: [projectId, branch, path, path, limit],
  });
  return result.rows.map(toConstraint);
}

export async function constraintStats(
  sql: Sql,
  projectId: string,
  branch: string,
): Promise<ConstraintStats> {
  const result = await sql.execute({
    sql: `SELECT count(*) AS active,
                 coalesce(sum(CASE WHEN severity = 'blocking' THEN 1 ELSE 0 END), 0) AS blocking
            FROM negative_constraints
           WHERE project_id = ? AND status = 'active'
             AND (branch IS NULL OR branch = ?)`,
    args: [projectId, branch],
  });
  const row = result.rows[0];
  if (row === undefined) return { active: 0, blocking: 0 };
  return { active: integer(row, "active"), blocking: integer(row, "blocking") };
}

/**
 * Branch-applicable active constraints, ordered the same way as the per-path
 * query. The capsule renders these as `DO NOT RETRY`, so the order is part of
 * the artifact: blocking first, then most frequently observed, then newest.
 */
export async function listActiveConstraints(
  sql: Sql,
  projectId: string,
  branch: string,
  limit = 10,
): Promise<NegativeConstraint[]> {
  const result = await sql.execute({
    sql: `${SELECT}
           WHERE project_id = ? AND status = 'active'
             AND (branch IS NULL OR branch = ?)
           ORDER BY CASE severity WHEN 'blocking' THEN 0 ELSE 1 END,
                    occurrences DESC, created_at DESC, id ASC
           LIMIT ?`,
    args: [projectId, branch, limit],
  });
  return result.rows.map(toConstraint);
}
