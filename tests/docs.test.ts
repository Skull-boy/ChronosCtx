import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_SCHEMAS } from "@chronos-ctx/core-engine";
import { TOOL_ERROR_CODES } from "@chronos-ctx/shared-types";
import { describe, expect, it } from "vitest";
import { renderHttpApiReference } from "../scripts/gen-http-api.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REFERENCE = join(ROOT, "docs", "reference", "http-api.mdx");

describe("generated HTTP API reference", () => {
  it("matches docs/reference/http-api.mdx byte for byte", () => {
    const committed = readFileSync(REFERENCE, "utf8");
    expect(committed).toBe(renderHttpApiReference());
  });

  it("documents every zod tool and does not advertise context_rewind", () => {
    const page = readFileSync(REFERENCE, "utf8");
    for (const name of Object.keys(TOOL_SCHEMAS)) {
      expect(page).toContain(`POST /v1/tools/${name}\``);
    }
    expect(page).not.toContain("/v1/tools/context_rewind");
    expect(page).not.toContain("### `context_rewind`");
  });

  it("carries the shared error-code union and no generation timestamp", () => {
    const page = readFileSync(REFERENCE, "utf8");
    for (const code of TOOL_ERROR_CODES) {
      expect(page).toContain(`\`${code}\``);
    }
    expect(page).not.toMatch(/\bgenerated at\b/iu);
    expect(page).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u);
  });
});
