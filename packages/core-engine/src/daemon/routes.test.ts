import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Clock, createIdGenerator } from "@chronos-ctx/shared-types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../db/client.js";
import { migrate } from "../db/migrate.js";
import { type Engine, openEngine } from "../engine.js";
import { insertVerificationEvent } from "../repositories/verification.js";
import { DaemonServer } from "./server.js";
import { TokenStore } from "./tokens.js";

class FixedClock implements Clock {
  public t = Date.UTC(2026, 10, 1);

  public now(): number {
    this.t += 10;
    return this.t;
  }
}

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: unknown;
}

function call(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const payload =
      options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body), "utf8");
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method,
        path: options.path,
        headers: {
          ...(payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": String(payload.length),
              }),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown = null;
          try {
            body = text.length === 0 ? null : JSON.parse(text);
          } catch {
            body = text;
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
        });
      },
    );
    request.on("error", reject);
    if (payload !== undefined) request.write(payload);
    request.end();
  });
}

function errorCode(body: unknown): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  return (error as { code?: unknown }).code;
}

let dir: string;
let db: Database;
let engine: Engine;
let server: DaemonServer;
let projectId: string;
let writeToken: string;
let readToken: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "chronos-routes-"));
  db = await openDatabase({ file: join(dir, "chronos.db") });
  await migrate(db);
  const clock = new FixedClock();
  const ids = createIdGenerator({ clock, deterministic: true });
  engine = await openEngine({ database: db, clock, ids, migrate: false });

  const created = await engine.projects.create({
    slug: "routes-fixture",
    name: "Routes Fixture",
    activeObjective: "Exercise the HTTP tool dispatcher.",
  });
  projectId = created.project.id;

  const tokens = new TokenStore({ clock });
  writeToken = (await tokens.issue({ label: "write", scopes: ["read", "write"] })).token;
  readToken = (await tokens.issue({ label: "read", scopes: ["read"] })).token;

  server = new DaemonServer({
    engine,
    tokens,
    port: 0,
    version: "test",
    pid: 5150,
  });
  await server.start();
});

afterAll(async () => {
  await server.stop();
  engine.close();
  db.close();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // Windows can hold a WAL handle briefly after close.
  }
});

function headers(token = writeToken): Record<string, string> {
  return {
    host: `127.0.0.1:${server.port}`,
    authorization: `Bearer ${token}`,
  };
}

async function tool(name: string, body: unknown, token = writeToken): Promise<HttpResponse> {
  return call(server.port, {
    method: "POST",
    path: `/v1/tools/${name}`,
    headers: headers(token),
    body,
  });
}

describe("HTTP tool dispatcher (roadmap 1.9)", () => {
  it("serves the generated OpenAPI document to a read token", async () => {
    const response = await call(server.port, {
      method: "GET",
      path: "/v1/openapi.json",
      headers: headers(readToken),
    });
    expect(response.status).toBe(200);
    const document = response.body as { openapi: string; paths: Record<string, unknown> };
    expect(document.openapi).toBe("3.1.0");
    expect(document.paths["/v1/tools/context_commit"]).toBeDefined();
    expect(document.paths["/v1/tools/context_rewind"]).toBeUndefined();
  });

  it("commits a node and serves it back through page_in", async () => {
    const commit = await tool("context_commit", {
      project_id: projectId,
      path: "api/routes",
      title: "Routes",
      summary: "The HTTP routes",
      content: "A commit over HTTP is a normal versioned write.",
    });
    expect(commit.status).toBe(200);
    expect(commit.body).toMatchObject({
      ok: true,
      path: "api/routes",
      version: 1,
      status: "unverified",
    });

    const pageIn = await tool(
      "context_page_in",
      { project_id: projectId, paths: ["api/routes"] },
      readToken,
    );
    expect(pageIn.status).toBe(200);
    expect((pageIn.body as { nodes: unknown[] }).nodes).toHaveLength(1);
  });

  it("refuses verified without evidence and accepts a same-project event", async () => {
    const first = await tool("context_commit", {
      project_id: projectId,
      path: "auth/verified",
      title: "Auth",
      summary: "JWT validation",
      content: "Version one.",
    });
    expect(first.status).toBe(200);

    const refused = await tool("context_commit", {
      project_id: projectId,
      path: "auth/verified",
      title: "Auth",
      summary: "JWT validation",
      content: "Version two.",
      status: "verified",
    });
    expect(refused.status).toBe(409);
    expect(errorCode(refused.body)).toBe("EVIDENCE_REQUIRED");

    const event = await insertVerificationEvent(db, {
      id: engine.ids.id("vev"),
      projectId,
      kind: "test_pass",
      exitCode: 0,
      now: engine.clock.now(),
    });
    const verified = await tool("context_commit", {
      project_id: projectId,
      path: "auth/verified",
      title: "Auth",
      summary: "JWT validation",
      content: "Version three.",
      status: "verified",
      verification_event_id: event.id,
    });
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({
      ok: true,
      status: "verified",
      verificationEventId: event.id,
    });
  });

  it("reports a version conflict with the current version", async () => {
    await tool("context_commit", {
      project_id: projectId,
      path: "tasks/active",
      title: "Tasks",
      summary: "Active tasks",
      content: "One task.",
    });
    const conflict = await tool("context_commit", {
      project_id: projectId,
      path: "tasks/active",
      title: "Tasks",
      summary: "Active tasks",
      content: "A stale write.",
      expected_version: 0,
    });
    expect(conflict.status).toBe(409);
    expect(errorCode(conflict.body)).toBe("VERSION_CONFLICT");
  });

  it("rejects a body-declared surface rather than trusting it", async () => {
    const response = await tool("context_commit", {
      project_id: projectId,
      path: "auth/forged",
      title: "Forged",
      summary: "A surface claim in the body",
      content: "Should never be written.",
      source_surface: "gemini-web",
    });
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe("INVALID_REQUEST");
  });

  it("creates a checkpoint and reports snapshot dedupe", async () => {
    const first = await tool("context_checkpoint", {
      project_id: projectId,
      message: "green",
      is_green_build: true,
    });
    expect(first.status).toBe(200);
    const firstBody = first.body as {
      checkpoint: { isGreenBuild: boolean; snapshotHash: string };
      deduped: boolean;
    };
    expect(firstBody.checkpoint.isGreenBuild).toBe(true);
    expect(firstBody.deduped).toBe(false);

    const second = await tool("context_checkpoint", {
      project_id: projectId,
      message: "unchanged",
    });
    expect(second.status).toBe(200);
    const secondBody = second.body as {
      checkpoint: { snapshotHash: string };
      deduped: boolean;
    };
    expect(secondBody.deduped).toBe(true);
    expect(secondBody.checkpoint.snapshotHash).toBe(firstBody.checkpoint.snapshotHash);
  });

  it("creates a logical fork and rejects a duplicate name", async () => {
    const fork = await tool("context_fork", {
      project_id: projectId,
      branch: "side",
      from_branch: "main",
    });
    expect(fork.status).toBe(200);
    expect(fork.body).toMatchObject({
      ok: true,
      branch: { name: "side", baseBranch: "main" },
    });

    const duplicate = await tool("context_fork", {
      project_id: projectId,
      branch: "side",
    });
    expect(duplicate.status).toBe(409);
    expect(errorCode(duplicate.body)).toBe("CONFLICT");
  });

  it("downgrades agent blocking, dedupes repeats and accepts failing evidence", async () => {
    const first = await tool("context_flag_dead_end", {
      project_id: projectId,
      failed_approach: "Use jose@4 on Edge",
      failure_reason: "The runtime rejects the crypto import",
      severity: "blocking",
    });
    expect(first.status).toBe(200);
    const firstBody = first.body as {
      constraint: { id: string };
      severity: string;
      occurrences: number;
      warnings: Array<{ code: string }>;
    };
    expect(firstBody.severity).toBe("caution");
    expect(firstBody.warnings[0]?.code).toBe("CONSTRAINT_DOWNGRADED");

    const repeat = await tool("context_flag_dead_end", {
      project_id: projectId,
      failed_approach: "  use  JOSE@4 on edge ",
      failure_reason: "The same error again",
    });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({
      constraint: { id: firstBody.constraint.id },
      occurrences: 2,
    });

    const evidenceBacked = await tool("context_flag_dead_end", {
      project_id: projectId,
      failed_approach: "Run the migration without a lock",
      failure_reason: "Two writers deadlocked",
      severity: "blocking",
      evidence_kind: "test_failure",
      evidence: { command: "pnpm test", exit_code: 1 },
    });
    expect(evidenceBacked.status).toBe(200);
    expect((evidenceBacked.body as { severity: string }).severity).toBe("blocking");
  });

  it("requires write scope for a write tool", async () => {
    const response = await tool(
      "context_commit",
      {
        project_id: projectId,
        path: "auth/read-only",
        title: "Read only",
        summary: "Should be rejected",
        content: "No write scope.",
      },
      readToken,
    );
    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe("UNAUTHORIZED");
  });

  it("returns 404 for a tool that does not exist", async () => {
    const response = await tool("context_rewind", {
      project_id: projectId,
      to_checkpoint_id: "chk_00000000000000000000000000",
      failed_approach: "Nothing",
      failure_reason: "Phase 2",
    });
    expect(response.status).toBe(404);
    expect(errorCode(response.body)).toBe("INVALID_REQUEST");

    const prototype = await tool("__proto__", {});
    expect(prototype.status).toBe(404);
    expect(errorCode(prototype.body)).toBe("INVALID_REQUEST");
  });

  it("reports a missing project as PROJECT_NOT_FOUND", async () => {
    const response = await tool("context_commit", {
      project_id: "prj_00000000000000000000000000",
      path: "missing/project",
      title: "Missing",
      summary: "No project",
      content: "Nothing to write.",
    });
    expect(response.status).toBe(404);
    expect(errorCode(response.body)).toBe("PROJECT_NOT_FOUND");
  });
});
