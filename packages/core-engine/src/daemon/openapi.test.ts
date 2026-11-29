import { TOOL_ERROR_CODES } from "@chronos-ctx/shared-types";
import { describe, expect, it } from "vitest";
import { buildOpenApiDocument, toolJsonSchema } from "./openapi.js";
import { TOOL_SCHEMAS, TOOL_SCOPES } from "./tools.js";

interface JsonSchema {
  type?: string;
  required?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, JsonSchema>;
  maximum?: number;
  enum?: string[];
}

function schemaOf(name: keyof typeof TOOL_SCHEMAS): JsonSchema {
  return toolJsonSchema(name) as JsonSchema;
}

function collectRefs(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, out);
    return out;
  }
  if (typeof value !== "object" || value === null) return out;
  for (const [key, child] of Object.entries(value)) {
    if (key === "$ref" && typeof child === "string") out.push(child);
    else collectRefs(child, out);
  }
  return out;
}

describe("OpenAPI 3.1 generated from the dispatcher schemas (gate 1.9)", () => {
  const document = buildOpenApiDocument({ version: "9.9.9" });

  it("identifies itself as OpenAPI 3.1 with the supplied version", () => {
    expect(document.openapi).toBe("3.1.0");
    expect(document.info.version).toBe("9.9.9");
    expect(document.info.title).toContain("ChronosCtx");
  });

  it("documents every tool once and does not fake context_rewind", () => {
    const toolPaths = Object.keys(document.paths)
      .filter((path) => path.startsWith("/v1/tools/"))
      .sort();
    expect(toolPaths).toEqual(
      [
        "context_boot",
        "context_capsule",
        "context_checkpoint",
        "context_commit",
        "context_flag_dead_end",
        "context_fork",
        "context_page_in",
      ]
        .map((name) => `/v1/tools/${name}`)
        .sort(),
    );
    expect(document.paths["/v1/tools/context_rewind"]).toBeUndefined();
    expect(document.paths["/v1/health"]).toBeDefined();
    expect(document.paths["/v1/projects"]).toBeDefined();
    expect(document.paths["/v1/openapi.json"]).toBeDefined();
  });

  it("keeps the commit request schema equal to what the dispatcher validates", () => {
    const schema = schemaOf("context_commit");
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(
      expect.arrayContaining(["project_id", "path", "title", "summary", "content"]),
    );
    expect(schema.required).not.toContain("status");
    expect(schema.properties?.path?.type).toBe("string");
    expect(schema.properties?.status?.enum).toEqual(["unverified", "verified", "deprecated"]);
    expect(schema.properties?.expected_version?.type).toBe("integer");
  });

  it("carries the exact boot budget into the schema", () => {
    const schema = schemaOf("context_boot");
    expect(schema.required).toEqual(["project_id"]);
    expect(schema.properties?.max_tokens?.maximum).toBe(200);
    expect(schema.properties?.branch?.type).toBe("string");
  });

  it("requires a new branch name for a fork and the dead-end evidence shape", () => {
    const fork = schemaOf("context_fork");
    expect(fork.required).toEqual(expect.arrayContaining(["project_id", "branch"]));

    const flag = schemaOf("context_flag_dead_end");
    expect(flag.required).toEqual(
      expect.arrayContaining(["project_id", "failed_approach", "failure_reason"]),
    );
    expect(flag.properties?.severity?.enum).toEqual(["caution", "blocking"]);
  });

  it("uses the shared error-code union rather than a second list", () => {
    const components = document.components as {
      schemas: { ToolError: { properties: { code: { enum: string[] } } } };
    };
    expect(components.schemas.ToolError.properties.code.enum).toEqual([...TOOL_ERROR_CODES]);
    expect(components.schemas.ToolError.properties.code.enum).toContain("CONSTRAINT_NOT_FOUND");
  });

  it("maps each tool to a read or write scope", () => {
    expect(Object.keys(TOOL_SCOPES)).toHaveLength(Object.keys(TOOL_SCHEMAS).length);
    expect(TOOL_SCOPES.context_boot).toBe("read");
    expect(TOOL_SCOPES.context_page_in).toBe("read");
    expect(TOOL_SCOPES.context_capsule).toBe("read");
    expect(TOOL_SCOPES.context_commit).toBe("write");
    expect(TOOL_SCOPES.context_checkpoint).toBe("write");
    expect(TOOL_SCOPES.context_fork).toBe("write");
    expect(TOOL_SCOPES.context_flag_dead_end).toBe("write");
  });

  it("resolves every $ref to a declared component", () => {
    const refs = collectRefs(document);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith("#/components/")).toBe(true);
      let node: unknown = document;
      for (const part of ref.slice(2).split("/")) {
        node =
          typeof node === "object" && node !== null
            ? (node as Record<string, unknown>)[part]
            : undefined;
      }
      expect(node, ref).toBeDefined();
    }
  });

  it("is deterministic and round-trips through JSON", () => {
    const again = buildOpenApiDocument({ version: "9.9.9" });
    expect(again).toEqual(document);
    expect(JSON.parse(JSON.stringify(document))).toEqual(document);
  });
});
