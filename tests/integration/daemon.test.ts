import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { BootService, DaemonServer, type Engine, TokenStore } from "@chronos-ctx/core-engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkpoint, commitNode, createHarness, type Harness } from "./helpers.js";

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: unknown;
}

let h: Harness;
let engine: Engine;
let server: DaemonServer;
let readToken: string;
let writeToken: string;
let expiredToken: string;

function call(options: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
  contentType?: string;
}): Promise<HttpResponse> {
  const payload =
    options.rawBody !== undefined
      ? Buffer.from(options.rawBody, "utf8")
      : options.body === undefined
        ? undefined
        : Buffer.from(JSON.stringify(options.body), "utf8");

  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: server.port,
        method: options.method,
        path: options.path,
        headers: {
          host: `127.0.0.1:${server.port}`,
          ...(payload === undefined
            ? {}
            : {
                "content-type": options.contentType ?? "application/json",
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

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

beforeAll(async () => {
  h = await createHarness();
  engine = h.engine;
  await commitNode(h, {
    path: "daemon/seed",
    summary: "Seeded for the HTTP suite.",
    content: "Seed content served over loopback.",
  });
  await checkpoint(h, "main", "daemon seed");

  const tokens = new TokenStore({ clock: h.clock });
  readToken = (await tokens.issue({ label: "reader", scopes: ["read"] })).token;
  writeToken = (await tokens.issue({ label: "writer", scopes: ["read", "write"] })).token;
  expiredToken = (
    await tokens.issue({
      label: "expired",
      scopes: ["read", "write"],
      expiresAt: h.clock.t + 1000,
    })
  ).token;
  h.clock.t += 10_000;

  server = new DaemonServer({
    engine,
    tokens,
    port: 0,
    maxBodyBytes: 512,
    version: "integration",
    pid: 4242,
  });
  await server.start();
});

afterAll(async () => {
  await server?.stop();
  h?.close();
});

describe("daemon HTTP integration", () => {
  it("serves an unauthenticated health check with the schema version", async () => {
    const response = await call({ method: "GET", path: "/v1/health" });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      status: "ok",
      version: "integration",
      pid: 4242,
    });
    const schema = (response.body as { schema: { current: number; latest: number } }).schema;
    expect(schema.current).toBe(schema.latest);
  });

  it("requires a bearer token for the project list", async () => {
    const response = await call({ method: "GET", path: "/v1/projects" });
    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe("UNAUTHORIZED");
  });

  it("lists projects with a read token", async () => {
    const response = await call({
      method: "GET",
      path: "/v1/projects",
      headers: auth(readToken),
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true });
    expect((response.body as { projects: unknown[] }).projects).toHaveLength(1);
  });

  it("refuses a write tool with a read token", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_commit",
      headers: auth(readToken),
      body: {
        project_id: h.projectId,
        path: "daemon/denied",
        title: "Denied",
        summary: "Should not be written.",
        content: "Denied.",
      },
    });
    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe("UNAUTHORIZED");
  });

  it("commits through the shared dispatcher with a write token", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_commit",
      headers: auth(writeToken),
      body: {
        project_id: h.projectId,
        path: "daemon/http-commit",
        title: "HTTP commit",
        summary: "Written over loopback.",
        content: "Committed over HTTP.",
      },
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      path: "daemon/http-commit",
      version: 1,
      status: "unverified",
    });
  });

  it("serves the HTTP commit back through context_page_in", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_page_in",
      headers: auth(readToken),
      body: {
        project_id: h.projectId,
        paths: ["daemon/http-commit"],
      },
    });
    expect(response.status).toBe(200);
    expect((response.body as { text: string }).text).toContain("Committed over HTTP.");
  });

  it("rejects an unknown tool route with 404", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_rewind",
      headers: auth(writeToken),
      body: {},
    });
    expect(response.status).toBe(404);
    expect(errorCode(response.body)).toBe("INVALID_REQUEST");
  });

  it("rejects an extra field against the strict schema", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_boot",
      headers: auth(readToken),
      body: { project_id: h.projectId, bogus: true },
    });
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe("INVALID_REQUEST");
  });

  it("rejects malformed JSON", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_boot",
      headers: auth(readToken),
      rawBody: "{not json",
    });
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe("INVALID_REQUEST");
  });

  it("rejects an oversized body before parsing it", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_commit",
      headers: auth(writeToken),
      body: {
        project_id: h.projectId,
        path: "daemon/too-large",
        title: "Too large",
        summary: "Body exceeds the configured cap.",
        content: "x".repeat(2000),
      },
    });
    expect(response.status).toBe(413);
    expect(errorCode(response.body)).toBe("BUDGET_EXCEEDED");
  });

  it("rejects a non-JSON content type", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_boot",
      headers: auth(readToken),
      rawBody: JSON.stringify({ project_id: h.projectId }),
      contentType: "text/plain",
    });
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe("INVALID_REQUEST");
  });

  it("requires auth for the OpenAPI document", async () => {
    const response = await call({ method: "GET", path: "/v1/openapi.json" });
    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe("UNAUTHORIZED");
  });

  it("generates an OpenAPI document for all seven tools", async () => {
    const response = await call({
      method: "GET",
      path: "/v1/openapi.json",
      headers: auth(readToken),
    });
    expect(response.status).toBe(200);
    const document = response.body as {
      openapi: string;
      paths: Record<string, { post?: { "x-chronos-scope"?: string } }>;
    };
    expect(document.openapi).toBe("3.1.0");
    const toolPaths = Object.keys(document.paths).filter((path) => path.startsWith("/v1/tools/"));
    expect(toolPaths).toHaveLength(7);
    expect(document.paths["/v1/tools/context_commit"]?.post?.["x-chronos-scope"]).toBe("write");
    expect(document.paths["/v1/tools/context_boot"]?.post?.["x-chronos-scope"]).toBe("read");
  });

  it("serves context_boot with the same counts as the engine", async () => {
    const direct = await new BootService({ db: engine.db }).boot({ projectId: h.projectId });
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_boot",
      headers: auth(readToken),
      body: { project_id: h.projectId },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      counts: unknown;
      envelope: { surface: string; tier: string };
    };
    expect(body.counts).toEqual(direct.counts);
    expect(body.envelope).toMatchObject({ surface: "extension", tier: "T2" });
  });

  it("forks a branch over HTTP", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_fork",
      headers: auth(writeToken),
      body: { project_id: h.projectId, branch: "http-fork", from_branch: "main" },
    });
    expect(response.status).toBe(200);
    const branches = await engine.projects.branches(h.projectId);
    expect(branches.map((branch) => branch.name)).toContain("http-fork");
  });

  it("records a dead end under the authenticated extension surface", async () => {
    const response = await call({
      method: "POST",
      path: "/v1/tools/context_flag_dead_end",
      headers: auth(writeToken),
      body: {
        project_id: h.projectId,
        failed_approach: "Retry Redis inside the request path",
        failure_reason: "one timeout became a forty-second tail",
        evidence_kind: "test_failure",
        evidence: { command: "pnpm test:failover", exit_code: 1 },
        severity: "blocking",
      },
    });
    expect(response.status).toBe(200);
    const body = response.body as {
      constraint: { id: string; severity: string; evidenceKind: string };
    };
    expect(body.constraint.severity).toBe("blocking");
    expect(body.constraint.evidenceKind).toBe("test_failure");
    const stored = await engine.db.execute({
      sql: "SELECT source_surface FROM negative_constraints WHERE id = ?",
      args: [body.constraint.id],
    });
    expect(stored.rows[0]?.source_surface).toBe("extension");
  });

  it("rejects an expired token", async () => {
    const response = await call({
      method: "GET",
      path: "/v1/projects",
      headers: auth(expiredToken),
    });
    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe("UNAUTHORIZED");
  });

  it("rejects a GET on a tool route", async () => {
    const response = await call({
      method: "GET",
      path: "/v1/tools/context_boot",
      headers: auth(readToken),
    });
    expect(response.status).toBe(404);
    expect(errorCode(response.body)).toBe("INVALID_REQUEST");
  });
});
