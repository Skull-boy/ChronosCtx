#!/usr/bin/env node
/**
 * Generate the HTTP API reference from the daemon's zod schemas.
 *
 * `buildOpenApiDocument` is the single description of the request contract: the
 * HTTP dispatcher validates the same `TOOL_SCHEMAS` objects. This script turns
 * that document into the checked-in `docs/reference/http-api.mdx`, so a schema
 * change is a documentation change and a stale page is caught by
 * `tests/docs.test.ts`.
 *
 * Usage:
 *   node scripts/gen-http-api.mjs             # write docs/reference/http-api.mdx
 *   node scripts/gen-http-api.mjs --check     # fail if the committed page is stale
 *   node scripts/gen-http-api.mjs --stdout    # print without writing
 *
 * Requires a built engine (`pnpm build`); the same dist the CLI and integration
 * suite use.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildOpenApiDocument,
  TOOL_SCHEMAS,
  TOOL_SCOPES,
  TOOL_SUMMARIES,
  toolJsonSchema,
} from "../packages/core-engine/dist/index.js";
import { TOOL_ERROR_CODES } from "../packages/shared-types/dist/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = join(ROOT, "docs", "reference", "http-api.mdx");

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function manifestVersion() {
  return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
}

function cell(value) {
  return String(value).replace(/\\/gu, "\\\\").replace(/\|/gu, "\\|").replace(/\s+/gu, " ").trim();
}

function typeLabel(schema) {
  if (schema === null || typeof schema !== "object") return "any";
  if (typeof schema.$ref === "string") {
    return schema.$ref.split("/").at(-1) ?? "object";
  }
  if (Array.isArray(schema.anyOf)) {
    const labels = [];
    for (const part of schema.anyOf) {
      const label = typeLabel(part);
      if (!labels.includes(label)) labels.push(label);
    }
    return labels.join(" | ");
  }
  if (Array.isArray(schema.type)) return schema.type.join(" | ");
  if (schema.type === "array") return `${typeLabel(schema.items ?? {})}[]`;
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.enum)) return "string";
  if (schema.properties !== undefined) return "object";
  return "any";
}

function range(minimum, maximum, unit) {
  const hasMin = typeof minimum === "number" && Math.abs(minimum) !== MAX_SAFE;
  const hasMax = typeof maximum === "number" && Math.abs(maximum) !== MAX_SAFE;
  if (hasMin && hasMax) return `${minimum}–${maximum} ${unit}`;
  if (hasMin) return `≥ ${minimum} ${unit}`;
  if (hasMax) return `≤ ${maximum} ${unit}`;
  return null;
}

function constraintText(schema) {
  if (schema === null || typeof schema !== "object") return "—";
  const parts = [];

  if (Array.isArray(schema.enum)) {
    parts.push(`one of ${schema.enum.map((value) => `\`${String(value)}\``).join(", ")}`);
  }
  if (typeof schema.const === "string" || typeof schema.const === "boolean") {
    parts.push(`const \`${String(schema.const)}\``);
  }

  const strings = range(schema.minLength, schema.maxLength, "chars");
  if (strings !== null) parts.push(strings);

  const numbers = range(schema.minimum, schema.maximum, "");
  if (numbers !== null) parts.push(numbers.trim());

  const items = range(schema.minItems, schema.maxItems, "items");
  if (items !== null) parts.push(items);

  if (schema.type === "object" && schema.additionalProperties === false) {
    parts.push("strict; unknown fields rejected");
  }

  return parts.length === 0 ? "—" : parts.join("; ");
}

function propertyTable(schema) {
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const properties = schema.properties ?? {};
  const rows = Object.entries(properties).map(([name, property]) => {
    const mark = required.has(name) ? "yes" : "no";
    return `| \`${name}\` | ${cell(typeLabel(property))} | ${mark} | ${cell(constraintText(property))} |`;
  });
  return ["| Field | Type | Required | Constraints |", "| --- | --- | --- | --- |", ...rows].join(
    "\n",
  );
}

function nestedSections(schema, depth, prefix) {
  const lines = [];
  const heading = "#".repeat(Math.min(depth, 6));
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const object =
      property.type === "object" && property.properties !== undefined
        ? property
        : property.type === "array" && property.items?.type === "object"
          ? property.items
          : null;
    if (object === null) continue;
    lines.push("", `${heading} \`${prefix}${name}\``, "", propertyTable(object));
    lines.push(...nestedSections(object, depth + 1, `${prefix}${name}.`));
  }
  return lines;
}

function endpointTable(document) {
  const rows = [];
  for (const [path, operations] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      const scope = operation["x-chronos-scope"] ?? "—";
      const auth =
        Array.isArray(operation.security) && operation.security.length === 0 ? "none" : "bearer";
      rows.push(
        `| \`${method.toUpperCase()}\` | \`${path}\` | ${cell(scope)} | ${auth} | ${cell(operation.summary ?? "")} |`,
      );
    }
  }
  return [
    "| Method | Path | Scope | Auth | Summary |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

function errorCodeTable() {
  return ["| Code |", "| --- |", ...TOOL_ERROR_CODES.map((code) => `| \`${code}\` |`)].join("\n");
}

export function renderHttpApiReference(options = {}) {
  const version = options.version ?? manifestVersion();
  const document = buildOpenApiDocument({ version });
  const toolNames = Object.keys(TOOL_SCHEMAS);

  const lines = [
    "# HTTP API reference",
    "",
    "<!-- Generated by scripts/gen-http-api.mjs from the zod schemas in",
    "     packages/core-engine/src/daemon/tools.ts. Do not edit by hand. -->",
    "",
    `**Generated from the daemon schemas (version ${version}).** The dispatcher validates these`,
    "same zod objects, and `GET /v1/openapi.json` serves the OpenAPI 3.1 document this page",
    "renders. There is no hand-maintained second description of the request contract.",
    "",
    "Regenerate with:",
    "",
    "```bash",
    "pnpm docs:http                       # write docs/reference/http-api.mdx",
    "pnpm docs:http:check                 # fail if the committed page is stale",
    "```",
    "",
    "## Discovery",
    "",
    "The daemon binds loopback only, on the first free port in `4870–4899`, and writes the",
    "chosen port, pid and protocol version to `run/daemon.json` under `CHRONOS_HOME`. Port 4872",
    "is reserved for the Phase 7 firewall proxy and is never handed to the HTTP API.",
    "",
    "```bash",
    "chronos daemon status --json          # pid, port, ipc_path, protocol",
    "chronos daemon start                  # loopback HTTP + local IPC",
    "chronos api openapi --out openapi.json",
    "```",
    "",
    "## Authentication",
    "",
    "Every route except `GET /v1/health` requires a bearer token:",
    "",
    "```http",
    "Authorization: Bearer chr_<id>_<secret>",
    "```",
    "",
    "Tokens are issued with `chronos token issue --label <name> --scope <read|write|admin>`.",
    "The daemon stores only a scrypt hash and enforces scope, expiry and revocation. The",
    "**source surface** (`cli`, `extension`, a web chat surface, …) and the **enforcement tier**",
    "(`T0`–`T3`, `web`) are authenticated by the daemon and supplied to the dispatcher in",
    "`ToolContext`; they are never request fields. A web surface cannot promote a node to",
    "`verified` by claiming another surface in the body.",
    "",
    "`Host` must name the loopback address and the bound port, and a present `Origin` must match",
    "the allowlist. A rejected request receives `403 HOST_NOT_ALLOWED` or",
    "`403 ORIGIN_NOT_ALLOWED` before routing.",
    "",
    "## Endpoints",
    "",
    endpointTable(document),
    "",
    "## Response envelope",
    "",
    'A successful tool call returns `{ "ok": true, ... }` with the tool result. A failed call',
    "returns a typed error; the HTTP status is derived from the code and the body is stable:",
    "",
    "```json",
    "{",
    '  "ok": false,',
    '  "error": {',
    '    "code": "EVIDENCE_REQUIRED",',
    '    "message": "status=verified requires verification evidence",',
    '    "retriable": false,',
    '    "hint": "Run a check and pass verification_event_id, or commit with status=unverified."',
    "  }",
    "}",
    "```",
    "",
    "`retriable` is always present; `retry_after_ms`, `hint` and `details` are optional.",
    "Unknown fields in a request body are rejected with `INVALID_REQUEST`, not ignored.",
    "",
    "### Error codes",
    "",
    errorCodeTable(),
    "",
    "## Tools",
    "",
    "Every tool is a `POST` with a JSON body. `project_id` is required everywhere; `branch`",
    "defaults to the project's default branch. The tables below are rendered from the same",
    "JSON Schema the dispatcher validates, including enum values and numeric budgets.",
    "",
  ];

  for (const name of toolNames) {
    const operation = document.paths[`/v1/tools/${name}`]?.post ?? {};
    const scope = TOOL_SCOPES[name] ?? "—";
    const summary = operation.summary ?? TOOL_SUMMARIES[name] ?? "";
    const schema = toolJsonSchema(name);
    lines.push(
      `### \`${name}\``,
      "",
      summary,
      "",
      `\`POST /v1/tools/${name}\` · scope \`${scope}\``,
      "",
      propertyTable(schema),
      ...nestedSections(schema, 4, ""),
      "",
    );
  }

  lines.push(
    "## Notes on specific tools",
    "",
    "- `context_commit` is the only write that can produce `verified`, and only with a",
    "  `verification_event_id` for a promoting kind (`test_pass`, `build_pass`,",
    "  `typecheck_pass`, `user_approval`) and exit code `0`. See",
    "  [Epistemic status](../concepts/epistemics.mdx).",
    "- `context_page_in` and `context_capsule` compute freshness at read time and emit a",
    "  mandatory marker. See [Freshness](../concepts/freshness.mdx).",
    "- `context_rewind` does not exist in Phase 1 and is not advertised here.",
    "",
  );

  return `${lines.join("\n").replace(/\n{3,}/gu, "\n\n")}\n`;
}

function main() {
  const argv = process.argv.slice(2);
  const check = argv.includes("--check");
  const stdout = argv.includes("--stdout");
  const expected = renderHttpApiReference();

  if (stdout) {
    process.stdout.write(expected);
    return;
  }

  if (check) {
    let actual = "";
    try {
      actual = readFileSync(OUTPUT, "utf8");
    } catch {
      process.stderr.write(`docs:http:check: ${OUTPUT} is missing\n`);
      process.exitCode = 1;
      return;
    }
    if (actual !== expected) {
      process.stderr.write(
        `docs:http:check: ${OUTPUT} is stale; run \`pnpm docs:http\` and commit the result\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write("docs:http:check: HTTP reference matches the zod schemas\n");
    return;
  }

  mkdirSync(dirname(OUTPUT), { recursive: true });
  writeFileSync(OUTPUT, expected);
  process.stdout.write(`wrote ${OUTPUT} (${Object.keys(TOOL_SCHEMAS).length} tools)\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
