import {
  ChronosError,
  type Clock,
  type IdGenerator,
  isWebSurface,
  type SourceSurface,
  validatePath,
  type Warning,
} from "@chronos-ctx/shared-types";
import type { Database } from "../db/client.js";
import type { Sql } from "../db/sql.js";
import { assertWritable } from "../repositories/branches.js";
import {
  type ConstraintEvidenceKind,
  type ConstraintSeverity,
  type ConstraintStatus,
  constraintDedupeKey,
  findConstraintByDedupeKey,
  getConstraintById,
  incrementConstraintOccurrences,
  insertConstraint,
  listConstraints,
  type NegativeConstraint,
  promoteConstraint,
} from "../repositories/constraints.js";
import { getProjectById } from "../repositories/projects.js";
import { getVerificationEvent } from "../repositories/verification.js";

export const FAILED_APPROACH_MIN_CHARS = 3;
export const FAILED_APPROACH_MAX_CHARS = 500;
export const FAILURE_REASON_MIN_CHARS = 3;
export const FAILURE_REASON_MAX_CHARS = 2000;
const EVIDENCE_URLS_MAX = 5;

export const CONSTRAINT_EVIDENCE_KINDS: readonly ConstraintEvidenceKind[] = [
  "agent_reported",
  "test_failure",
  "build_failure",
  "user_reported",
  "incident",
];

export const CONSTRAINT_SEVERITIES: readonly ConstraintSeverity[] = ["blocking", "caution"];

export const CONSTRAINT_STATUSES: readonly ConstraintStatus[] = [
  "active",
  "superseded",
  "resolved",
];

export interface ConstraintEvidenceInput {
  command?: string;
  exit_code?: number;
  log_hash?: string;
  urls?: string[];
}

export interface FlagDeadEndInput {
  projectId: string;
  /** `null` records a project-global constraint that applies to every branch. */
  branch: string | null;
  nodePath?: string | null;
  failedApproach: string;
  failureReason: string;
  evidence?: ConstraintEvidenceInput | null;
  evidenceKind?: ConstraintEvidenceKind;
  /** Requested severity; evidence decides whether `blocking` survives. */
  severity?: ConstraintSeverity;
  sourceSurface?: SourceSurface;
  fromCheckpointId?: string | null;
  fromAbortedCheckpointId?: string | null;
  reviewAfter?: number | null;
}

export interface FlagDeadEndResult {
  constraint: NegativeConstraint;
  created: boolean;
  dedupeHit: boolean;
  occurrences: number;
  requestedSeverity: ConstraintSeverity;
  severity: ConstraintSeverity;
  promoted: boolean;
  attachedTo: Array<string | null>;
  warnings: Warning[];
}

export interface PromoteConstraintOptions {
  /** "user:alice" | "ci:github" — promotion is always attributed. */
  promotedBy: string;
  evidenceEventId?: string | null;
}

export interface ListConstraintOptions {
  branch?: string;
  status?: ConstraintStatus;
  limit?: number;
}

function normalizeNodePath(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value.trim().length === 0) return null;
  const result = validatePath(value);
  if (!result.ok) {
    throw new ChronosError(result.code, result.reason, { details: { path: value } });
  }
  return result.path;
}

function boundedText(value: string, field: string, min: number, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new ChronosError(
      "INVALID_REQUEST",
      `${field} must be ${min}-${max} characters after trimming`,
      { details: { field, length: trimmed.length } },
    );
  }
  return trimmed;
}

function assertEvidenceKind(value: ConstraintEvidenceKind): ConstraintEvidenceKind {
  if (!CONSTRAINT_EVIDENCE_KINDS.includes(value)) {
    throw new ChronosError("INVALID_REQUEST", `unknown evidence kind "${value}"`);
  }
  return value;
}

function assertSeverity(value: ConstraintSeverity): ConstraintSeverity {
  if (!CONSTRAINT_SEVERITIES.includes(value)) {
    throw new ChronosError("INVALID_REQUEST", `unknown severity "${value}"`);
  }
  return value;
}

/**
 * Evidence is stored as the roadmap's snake_case JSON so a capsule can cite it
 * without a second mapping. An empty object is the same as no evidence.
 */
function serializeEvidence(evidence: ConstraintEvidenceInput | null | undefined): string | null {
  if (evidence === undefined || evidence === null) return null;

  if (evidence.exit_code !== undefined && !Number.isInteger(evidence.exit_code)) {
    throw new ChronosError("INVALID_REQUEST", "evidence.exit_code must be an integer");
  }
  if (evidence.urls !== undefined && evidence.urls.length > EVIDENCE_URLS_MAX) {
    throw new ChronosError(
      "INVALID_REQUEST",
      `evidence.urls may contain at most ${EVIDENCE_URLS_MAX} entries`,
    );
  }

  const clean: Record<string, unknown> = {};
  if (evidence.command !== undefined && evidence.command.trim().length > 0) {
    clean.command = evidence.command.trim();
  }
  if (evidence.exit_code !== undefined) clean.exit_code = evidence.exit_code;
  if (evidence.log_hash !== undefined && evidence.log_hash.trim().length > 0) {
    clean.log_hash = evidence.log_hash.trim();
  }
  if (evidence.urls !== undefined && evidence.urls.length > 0) {
    clean.urls = evidence.urls.map((url) => url.trim()).filter((url) => url.length > 0);
  }
  return Object.keys(clean).length === 0 ? null : JSON.stringify(clean);
}

function hasEvidence(evidence: ConstraintEvidenceInput | null | undefined): boolean {
  return serializeEvidence(evidence) !== null;
}

interface SeverityDecision {
  severity: ConstraintSeverity;
  downgraded: boolean;
  reason: string | null;
}

function decideSeverity(
  requested: ConstraintSeverity,
  evidenceKind: ConstraintEvidenceKind,
  evidence: ConstraintEvidenceInput | null | undefined,
  surface: SourceSurface | undefined,
): SeverityDecision {
  if (requested === "caution") {
    return { severity: "caution", downgraded: false, reason: null };
  }
  if (surface !== undefined && isWebSurface(surface)) {
    return {
      severity: "caution",
      downgraded: true,
      reason: "web surfaces cannot create blocking constraints",
    };
  }
  if (evidenceKind === "test_failure" || evidenceKind === "build_failure") {
    if (evidence?.exit_code !== undefined && evidence.exit_code !== 0) {
      return { severity: "blocking", downgraded: false, reason: null };
    }
    return {
      severity: "caution",
      downgraded: true,
      reason: `${evidenceKind} requires a non-zero evidence exit code`,
    };
  }
  if (evidenceKind === "user_reported" || evidenceKind === "incident") {
    if (hasEvidence(evidence)) {
      return { severity: "blocking", downgraded: false, reason: null };
    }
    return {
      severity: "caution",
      downgraded: true,
      reason: `${evidenceKind} requires an evidence object`,
    };
  }
  return {
    severity: "caution",
    downgraded: true,
    reason: "agent-reported constraints stay caution until promoted",
  };
}

function downgradeWarning(reason: string, approach: string): Warning {
  return {
    code: "CONSTRAINT_DOWNGRADED",
    message: `${reason}; recorded "${approach}" as caution`,
  };
}

/**
 * The negative-constraint ledger (C8).
 *
 * Two rules meet here. Dedupe is an identity: the same normalised approach on
 * the same branch and node is one row with an occurrence counter, so an agent
 * retry loop cannot inflate the table. Severity is evidence-bound: an agent
 * cannot manufacture a veto over its own future options, and a web surface
 * cannot promote anything it wrote.
 */
export class ConstraintService {
  private readonly db: Database;
  private readonly ids: IdGenerator;
  private readonly clock: Clock;

  public constructor(options: { db: Database; ids: IdGenerator; clock: Clock }) {
    this.db = options.db;
    this.ids = options.ids;
    this.clock = options.clock;
  }

  public async flagDeadEnd(input: FlagDeadEndInput): Promise<FlagDeadEndResult> {
    const failedApproach = boundedText(
      input.failedApproach,
      "failed_approach",
      FAILED_APPROACH_MIN_CHARS,
      FAILED_APPROACH_MAX_CHARS,
    );
    const failureReason = boundedText(
      input.failureReason,
      "failure_reason",
      FAILURE_REASON_MIN_CHARS,
      FAILURE_REASON_MAX_CHARS,
    );
    const nodePath = normalizeNodePath(input.nodePath);
    const branch = input.branch ?? null;
    const evidenceKind = assertEvidenceKind(input.evidenceKind ?? "agent_reported");
    const requestedSeverity = assertSeverity(input.severity ?? "caution");
    const evidenceJson = serializeEvidence(input.evidence);
    const decision = decideSeverity(
      requestedSeverity,
      evidenceKind,
      input.evidence,
      input.sourceSurface,
    );
    const warnings =
      decision.downgraded && decision.reason !== null
        ? [downgradeWarning(decision.reason, failedApproach)]
        : [];
    const now = this.clock.now();

    return this.db.withTx(async (tx) => {
      const project = await getProjectById(tx, input.projectId);
      if (project === null) {
        throw new ChronosError("PROJECT_NOT_FOUND", `project ${input.projectId} does not exist`);
      }
      if (branch !== null) {
        await assertWritable(tx, project.id, branch);
      }

      const dedupeKey = constraintDedupeKey({
        branch,
        nodePath,
        failedApproach,
      });
      const existing = await findConstraintByDedupeKey(tx, project.id, dedupeKey);
      if (existing !== null) {
        const updated = await incrementConstraintOccurrences(tx, existing.id, now);
        const repeatWarnings: Warning[] = [];
        if (requestedSeverity === "blocking" && updated.severity !== "blocking") {
          repeatWarnings.push({
            code: "CONSTRAINT_DOWNGRADED",
            message:
              `existing constraint ${updated.id} is "${updated.severity}"; ` +
              "run `chronos constraints promote` to make it blocking",
          });
        }
        return {
          constraint: updated,
          created: false,
          dedupeHit: true,
          occurrences: updated.occurrences,
          requestedSeverity,
          severity: updated.severity,
          promoted: updated.severity === "blocking",
          attachedTo: [updated.nodePath],
          warnings: repeatWarnings,
        };
      }

      const constraint = await insertConstraint(tx, {
        id: this.ids.id("nc"),
        projectId: project.id,
        branch,
        nodePath,
        failedApproach,
        failureReason,
        evidenceKind,
        severity: decision.severity,
        evidenceJson,
        reviewAfter: input.reviewAfter ?? null,
        fromAbortedCheckpointId: input.fromAbortedCheckpointId ?? null,
        fromCheckpointId: input.fromCheckpointId ?? null,
        sourceSurface: input.sourceSurface ?? null,
        now,
      });

      return {
        constraint,
        created: true,
        dedupeHit: false,
        occurrences: constraint.occurrences,
        requestedSeverity,
        severity: constraint.severity,
        promoted: constraint.severity === "blocking",
        attachedTo: [constraint.nodePath],
        warnings,
      };
    });
  }

  /**
   * The human/CI path. Promotion is attributed, and an optional verification
   * event is checked for project ownership before it is cited.
   */
  public async promote(id: string, options: PromoteConstraintOptions): Promise<NegativeConstraint> {
    const promotedBy = options.promotedBy.trim();
    if (promotedBy.length === 0) {
      throw new ChronosError("INVALID_REQUEST", "promoted_by must not be empty");
    }
    const now = this.clock.now();

    return this.db.withTx(async (tx) => {
      const existing = await getConstraintById(tx, id);
      if (existing === null) {
        throw new ChronosError("CONSTRAINT_NOT_FOUND", `constraint ${id} does not exist`, {
          details: { constraint_id: id },
        });
      }
      if (existing.status !== "active") {
        throw new ChronosError(
          "CONFLICT",
          `constraint ${id} is ${existing.status} and cannot be promoted`,
          { details: { constraint_id: id, status: existing.status } },
        );
      }
      if (options.evidenceEventId !== undefined && options.evidenceEventId !== null) {
        await this.assertPromotionEvidence(tx, existing.projectId, options.evidenceEventId);
      }
      return promoteConstraint(tx, { id, promotedBy, now });
    });
  }

  public async list(
    projectId: string,
    options: ListConstraintOptions = {},
  ): Promise<NegativeConstraint[]> {
    const project = await getProjectById(this.db, projectId);
    if (project === null) {
      throw new ChronosError("PROJECT_NOT_FOUND", `project ${projectId} does not exist`);
    }
    const requestedLimit = options.limit ?? 50;
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1) {
      throw new ChronosError("INVALID_REQUEST", "limit must be a positive integer");
    }
    const limit = Math.min(requestedLimit, 500);
    return listConstraints(this.db, project.id, {
      ...(options.branch === undefined ? {} : { branch: options.branch }),
      ...(options.status === undefined ? {} : { status: options.status }),
      limit,
    });
  }

  private async assertPromotionEvidence(
    tx: Sql,
    projectId: string,
    eventId: string,
  ): Promise<void> {
    const event = await getVerificationEvent(tx, eventId);
    if (event === null) {
      throw new ChronosError("EVIDENCE_REQUIRED", `verification event ${eventId} does not exist`, {
        details: { verification_event_id: eventId },
      });
    }
    if (event.projectId !== projectId) {
      throw new ChronosError("EVIDENCE_REQUIRED", "promotion evidence belongs to another project", {
        details: { verification_event_id: eventId },
      });
    }
  }
}
