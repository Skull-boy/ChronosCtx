import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { type Clock, createIdGenerator } from "@chronos-ctx/shared-types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../db/client.js";
import { migrate } from "../db/migrate.js";
import { type Engine, openEngine } from "../engine.js";
import { IpcServer, ipcAddress } from "./ipc.js";

class TestClock implements Clock {
  public t = Date.UTC(2026, 0, 1);

  public now(): number {
    this.t += 10;
    return this.t;
  }
}

interface Waiter {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
}

class LineClient {
  private readonly socket: Socket;
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private readonly lines: string[] = [];
  private readonly waiters: Waiter[] = [];
  private closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => this.fail(new Error("socket error")));
    socket.on("close", () => this.fail(new Error("socket closed")));
  }

  public static connect(address: string): Promise<LineClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(address);
      socket.once("connect", () => resolve(new LineClient(socket)));
      socket.once("error", reject);
    });
  }

  public send(frame: unknown): void {
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  public sendRaw(text: string): void {
    this.socket.write(text);
  }

  public nextLine(): Promise<string> {
    const line = this.lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (this.closed) return Promise.reject(new Error("socket closed"));
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  public async nextJson<T = Record<string, unknown>>(): Promise<T> {
    return JSON.parse(await this.nextLine()) as T;
  }

  public close(): void {
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk);
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(newline + 1);
      const waiter = this.waiters.shift();
      if (waiter !== undefined) waiter.resolve(line);
      else this.lines.push(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  private fail(error: Error): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }
}

let dir: string;
let db: Database;
let engine: Engine;
let server: IpcServer;
let address: string;
let projectId: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "chronos-ipc-"));
  db = await openDatabase({ file: join(dir, "chronos.db") });
  await migrate(db);
  const clock = new TestClock();
  const ids = createIdGenerator({ clock, deterministic: true });
  engine = await openEngine({ home: dir, database: db, clock, ids, migrate: false });
  projectId = (await engine.projects.create({ slug: "ipc", name: "IPC" })).project.id;
  server = new IpcServer({
    engine,
    version: "test",
    pid: 8080,
    maxFrameBytes: 2048,
  });
  address = await server.start();
});

afterEach(async () => {
  await server.stop();
  engine.close();
  db.close();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {
    // Windows can hold a WAL handle briefly.
  }
});

describe("IPC transport (roadmap 1.9)", () => {
  it("round-trips context_boot and context_commit over the socket", async () => {
    const client = await LineClient.connect(address);
    try {
      client.send({ id: 1, tool: "context_boot", params: { project_id: projectId } });
      const boot = await client.nextJson<{
        id: number;
        ok: boolean;
        result: { branch: string; envelope: { surface: string; tier: string } };
      }>();
      expect(boot.id).toBe(1);
      expect(boot.ok).toBe(true);
      expect(boot.result.branch).toBe("main");
      expect(boot.result.envelope.surface).toBe("cli");
      expect(boot.result.envelope.tier).toBe("T1");

      client.send({
        id: "commit-1",
        tool: "context_commit",
        params: {
          project_id: projectId,
          path: "auth/spec",
          title: "Auth spec",
          summary: "Tokens are scoped",
          content: "Bearer tokens are scoped.",
        },
      });
      const commit = await client.nextJson<{
        id: string;
        ok: boolean;
        result: { version: number; status: string };
      }>();
      expect(commit.id).toBe("commit-1");
      expect(commit.ok).toBe(true);
      expect(commit.result).toMatchObject({ version: 1, status: "unverified" });
    } finally {
      client.close();
    }
  });

  it("preserves request order on one connection", async () => {
    const client = await LineClient.connect(address);
    try {
      client.send({ id: 1, tool: "context_boot", params: { project_id: projectId } });
      client.send({ id: 2, tool: "context_boot", params: { project_id: projectId } });
      const first = await client.nextJson<{ id: number }>();
      const second = await client.nextJson<{ id: number }>();
      expect([first.id, second.id]).toEqual([1, 2]);
    } finally {
      client.close();
    }
  });

  it("echoes the id and returns a domain error for an unknown tool", async () => {
    const client = await LineClient.connect(address);
    try {
      client.send({ id: "abc", tool: "context_rewind", params: {} });
      const response = await client.nextJson<{
        id: string;
        ok: boolean;
        error: { code: string };
      }>();
      expect(response.id).toBe("abc");
      expect(response.ok).toBe(false);
      expect(response.error.code).toBe("INVALID_REQUEST");
    } finally {
      client.close();
    }
  });

  it("recovers after a malformed frame on the same connection", async () => {
    const client = await LineClient.connect(address);
    try {
      client.sendRaw("this is not json\n");
      const malformed = await client.nextJson<{
        id: null;
        ok: boolean;
        error: { code: string };
      }>();
      expect(malformed.id).toBeNull();
      expect(malformed.error.code).toBe("INVALID_REQUEST");

      client.send({ id: 3, tool: "context_boot", params: { project_id: projectId } });
      const recovered = await client.nextJson<{ id: number; ok: boolean }>();
      expect(recovered).toMatchObject({ id: 3, ok: true });
    } finally {
      client.close();
    }
  });

  it("rejects a frame without an id or a non-object frame", async () => {
    const client = await LineClient.connect(address);
    try {
      client.send({ tool: "context_boot", params: { project_id: projectId } });
      const missingId = await client.nextJson<{ id: null; error: { code: string } }>();
      expect(missingId.id).toBeNull();
      expect(missingId.error.code).toBe("INVALID_REQUEST");

      client.sendRaw("[]\n");
      const array = await client.nextJson<{ id: null; error: { code: string } }>();
      expect(array.id).toBeNull();
      expect(array.error.code).toBe("INVALID_REQUEST");
    } finally {
      client.close();
    }
  });

  it("rejects an oversized frame without buffering it", async () => {
    const client = await LineClient.connect(address);
    try {
      client.send({
        id: 1,
        tool: "context_boot",
        params: { project_id: projectId, padding: "x".repeat(3000) },
      });
      const response = await client.nextJson<{
        id: null;
        ok: boolean;
        error: { code: string; details?: { max_bytes?: number } };
      }>();
      expect(response.id).toBeNull();
      expect(response.ok).toBe(false);
      expect(response.error.code).toBe("BUDGET_EXCEEDED");
      expect(response.error.details?.max_bytes).toBe(2048);
    } finally {
      client.close();
    }
  });

  it("serves concurrent clients", async () => {
    const responses = await Promise.all(
      Array.from({ length: 8 }, async (_, index) => {
        const client = await LineClient.connect(address);
        try {
          client.send({
            id: index,
            tool: "context_boot",
            params: { project_id: projectId },
          });
          return await client.nextJson<{ id: number; ok: boolean }>();
        } finally {
          client.close();
        }
      }),
    );

    expect(responses).toHaveLength(8);
    for (const [index, response] of responses.entries()) {
      expect(response).toMatchObject({ id: index, ok: true });
    }
  });

  it("cleans up the socket, unlinks a stale path and sets 0600", async () => {
    if (process.platform === "win32") {
      expect(server.address).toMatch(/^\\\\\.\\pipe\\chronos-ctx-/u);
      return;
    }

    expect(address).toBe(ipcAddress(dir));
    expect(existsSync(address)).toBe(true);
    expect(statSync(address).mode & 0o777).toBe(0o600);

    await server.stop();
    expect(existsSync(address)).toBe(false);

    writeFileSync(address, "stale socket placeholder");
    expect(existsSync(address)).toBe(true);

    await server.start();
    expect(existsSync(address)).toBe(true);
    expect(statSync(address).mode & 0o777).toBe(0o600);
  });
});
