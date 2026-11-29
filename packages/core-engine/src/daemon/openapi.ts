import { TOOL_ERROR_CODES } from "@chronos-ctx/shared-types";
import { z } from "zod";
import {
  TOOL_SCHEMAS,
  TOOL_SCOPES,
  TOOL_SUMMARIES,
  type ToolName,
  type ToolScope,
} from "./tools.js";

/**
 * OpenAPI 3.1 is generated from the same zod objects the daemon validates
 * (roadmap 1.9). There is no second, hand-maintained description of the
 * request contract, so a schema change is a document change.
 *
 * Zod 4 emits JSON Schema 2020-12, which is what OpenAPI 3.1 embeds. The
 * `$schema` keyword is removed because each request body is a schema object,
 * not a standalone schema resource.
 */

export interface OpenApiDocument {
  openapi: "3.1.0";
  info: { title: string; version: string; description: string };
  paths: Record<string, Record<string, unknown>>;
  components: Record<string, unknown>;
}

export interface BuildOpenApiOptions {
  version?: string;
}

function withoutSchemaKeyword(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("zod did not produce a JSON Schema object");
  }
  const { $schema, ...rest } = value as Record<string, unknown>;
  void $schema;
  return rest;
}

/** The request schema for one tool, exactly as the dispatcher validates it. */
export function toolJsonSchema(name: ToolName): Record<string, unknown> {
  return withoutSchemaKeyword(
    z.toJSONSchema(TOOL_SCHEMAS[name], { io: "input", target: "draft-2020-12" }),
  );
}

function toolResponseSchema(): Record<string, unknown> {
  return {
    type: "object",
    required: ["ok"],
    properties: { ok: { type: "boolean", const: true } },
    additionalProperties: true,
  };
}

function toolPath(name: ToolName): Record<string, unknown> {
  const scope: ToolScope = TOOL_SCOPES[name];
  return {
    post: {
      operationId: name,
      summary: TOOL_SUMMARIES[name],
      tags: ["tools"],
      "x-chronos-scope": scope,
      security: [{ bearerAuth: [] }],
      requestBody: {
        required: true,
        content: { "application/json": { schema: toolJsonSchema(name) } },
      },
      responses: {
        "200": {
          description: "Tool result",
          content: { "application/json": { schema: toolResponseSchema() } },
        },
        default: { $ref: "#/components/responses/ToolError" },
      },
    },
  };
}

export function buildOpenApiDocument(options: BuildOpenApiOptions = {}): OpenApiDocument {
  const version = options.version ?? "0.0.0";

  const paths: Record<string, Record<string, unknown>> = {
    "/v1/health": {
      get: {
        operationId: "health",
        summary: "Unauthenticated liveness and schema version.",
        tags: ["daemon"],
        security: [],
        responses: {
          "200": {
            description: "Daemon health",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ok", "status", "version", "pid", "schema"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    status: { type: "string", enum: ["ok"] },
                    version: { type: "string" },
                    pid: { type: "integer" },
                    schema: {
                      type: "object",
                      required: ["current", "latest", "pending"],
                      properties: {
                        current: { type: "integer" },
                        latest: { type: "integer" },
                        pending: { type: "boolean" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/v1/projects": {
      get: {
        operationId: "listProjects",
        summary: "List projects visible to the daemon.",
        tags: ["daemon"],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Project list",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ok", "projects"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    projects: { type: "array", items: { type: "object" } },
                  },
                },
              },
            },
          },
          default: { $ref: "#/components/responses/ToolError" },
        },
      },
    },
    "/v1/openapi.json": {
      get: {
        operationId: "openapi",
        summary: "This document.",
        tags: ["daemon"],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "OpenAPI 3.1 document",
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
    },
  };

  for (const name of Object.keys(TOOL_SCHEMAS) as ToolName[]) {
    paths[`/v1/tools/${name}`] = toolPath(name);
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "ChronosCtx local daemon API",
      version,
      description:
        "Loopback-only HTTP surface for the ChronosCtx single-writer daemon. " +
        "Surfaces and tiers are authenticated by the daemon; they are never request fields.",
    },
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "chr_<id>_<secret>",
        },
      },
      schemas: {
        ToolError: {
          type: "object",
          required: ["code", "message", "retriable"],
          properties: {
            code: { type: "string", enum: [...TOOL_ERROR_CODES] },
            message: { type: "string" },
            retriable: { type: "boolean" },
            retry_after_ms: { type: "integer", minimum: 0 },
            hint: { type: "string" },
            details: { type: "object", additionalProperties: true },
          },
          additionalProperties: false,
        },
      },
      responses: {
        ToolError: {
          description: "Domain error with a stable code",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ok", "error"],
                properties: {
                  ok: { type: "boolean", const: false },
                  error: { $ref: "#/components/schemas/ToolError" },
                },
              },
            },
          },
        },
      },
    },
  };
}
