import { promises as fs } from "node:fs";
import { z } from "zod";

import { errorResult } from "../errors.js";
import { checkPath } from "../path-policy.js";
import { validateAeProjectDoc } from "../validate.js";
import { defineTool, jsonResult, toMcpResult } from "./define-tool.js";

export const projectImportTool = defineTool({
  name: "ae_project_import_json",
  title: "Import project JSON",
  description:
    "Rebuild the project from JSON (produced by ae_project_export_json). " +
    "Supports `clearFirst`, `dryRun` (validate-only), `skipValidation`.",
  group: "document",
  blockedInReadOnly: true,
  effect: "destructive",
  inputShape: {
    inPath: z
      .string()
      .optional()
      .describe(
        "Absolute path to a JSON document produced by ae_project_export_json (must be inside AE_MCP_ALLOWED_DIRS). Mutually exclusive with `json`.",
      ),
    json: z
      .unknown()
      .optional()
      .describe("Inline JSON document (object, not string). Mutually exclusive with `inPath`."),
    clearFirst: z
      .boolean()
      .optional()
      .describe(
        "Remove all existing items from the current project before importing. Default: false (appends).",
      ),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        "If true, validate the document and return a plan without touching AE. Useful for debugging malformed exports.",
      ),
    skipValidation: z
      .boolean()
      .optional()
      .describe(
        "Skip Node-side schema validation. Only use if you trust the input and want to hand broken data to AE for diagnosis.",
      ),
  },
  handler: async (args, transport) => {
    let doc: unknown;
    if (args.inPath) {
      const check = checkPath(args.inPath, "read", "inPath");
      if (!check.ok) {
        return errorResult("FORBIDDEN", check.error, {
          details: { inPath: args.inPath },
          hint: check.hint,
        });
      }
      const abs = check.path;
      let text: string;
      try {
        const st = await fs.stat(abs);
        if (!st.isFile()) throw new Error("not a regular file");
        if (st.size > MAX_IMPORT_BYTES) {
          throw new Error(`file is ${st.size} bytes, over the ${MAX_IMPORT_BYTES}-byte limit`);
        }
        text = await fs.readFile(abs, "utf8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return errorResult(
          "IO",
          `cannot read project document at ${abs}: ${code ?? (err instanceof Error ? err.message : String(err))}`,
          { details: { inPath: abs } },
        );
      }
      try {
        doc = JSON.parse(text);
      } catch (err) {
        // Never echo the parser's message: V8 quotes the start of the input
        // ("Unexpected token 'x', \"<first bytes>\"... is not valid JSON"),
        // which would hand the first bytes of any non-JSON file back to the
        // caller. Report only where parsing stopped.
        const pos = /position (\d+)/.exec(err instanceof Error ? err.message : "")?.[1];
        return errorResult(
          "IO",
          `${abs} is not a valid JSON document${pos !== undefined ? ` (parse error at byte offset ${pos})` : ""}`,
          {
            details: { inPath: abs },
            hint: "inPath must point to a document produced by ae_project_export_json.",
          },
        );
      }
    } else if (args.json !== undefined) {
      doc = args.json;
    } else {
      return errorResult("INVALID_ARGS", "must provide either `inPath` or `json`", {
        hint: "`inPath` takes an absolute path to a document produced by ae_project_export_json; `json` takes the document inline as an object.",
      });
    }

    // Node-side validation: catch malformed docs before hitting AE.
    let warnings: unknown[] = [];
    if (!args.skipValidation) {
      const v = validateAeProjectDoc(doc);
      if (!v.ok) {
        return errorResult(
          "VALIDATION",
          "document failed schema validation:\n" +
            v.issues.map((i) => `  ${i.path || "(root)"}: ${i.message}`).join("\n"),
          {
            details: { issues: v.issues, warnings: v.warnings },
            hint: "Run with dryRun: true to inspect the plan, or skipValidation: true to hand the document to AE as-is for diagnosis.",
          },
        );
      }
      warnings = v.warnings;
    }

    // dryRun short-circuits BEFORE any AE mutation, with or without
    // validation — `skipValidation` must never turn a dry run into a real one.
    if (args.dryRun) {
      const items = (doc as { items?: unknown[] }).items ?? [];
      return jsonResult({
        dryRun: true,
        valid: !args.skipValidation,
        itemCount: items.length,
        warnings,
        summary: summarizePlan(doc),
      });
    }

    // Footage file references inside the document are paths AE will open on
    // import — caller-supplied paths like any other, so the same policy
    // applies. Checked after dryRun (which never reaches AE) and regardless of
    // skipValidation (which is about schema shape, not about trust).
    const footage = checkFootagePaths(doc);
    if (!footage.ok) {
      return errorResult("FORBIDDEN", footage.error, {
        details: { item: footage.item },
        hint: footage.hint,
      });
    }

    // The document travels as `payload`, NOT inlined into the generated source.
    // A real project serializes to megabytes; embedding that as an ExtendScript
    // literal meant handing the ES3 parser a multi-megabyte expression and
    // making every character in every layer name an escaping hazard. As a
    // payload it is parsed once, by JSON.parse, before our code ever runs.
    const code = `
        return AE.importProject(payload.doc, payload.opts);
    `;
    const result = await transport.execute({
      code,
      payload: { doc, opts: { clearFirst: !!args.clearFirst } },
      label: "project_import_json",
      timeoutMs: 600_000,
    });
    return toMcpResult(result);
  },
});

/** Largest JSON document inPath will read (256 MiB). */
const MAX_IMPORT_BYTES = 256 * 1024 * 1024;

/**
 * Run every `sourceKind: "file"` footage path in the document through the path
 * policy, replacing each with its canonical form in place. Defensive about
 * shape: skipValidation may hand us anything.
 */
function checkFootagePaths(
  doc: unknown,
): { ok: true } | { ok: false; error: string; hint: string; item: string } {
  const items = (doc as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return { ok: true };
  for (const [i, it] of items.entries()) {
    if (!it || typeof it !== "object") continue;
    const item = it as { sourceKind?: unknown; file?: unknown; name?: unknown };
    if (item.sourceKind !== "file" || item.file === null || item.file === undefined) continue;
    const label = `items[${i}]${typeof item.name === "string" ? ` ('${item.name}')` : ""}.file`;
    const check = checkPath(item.file, "read", label);
    if (!check.ok) return { ok: false, error: check.error, hint: check.hint, item: label };
    item.file = check.path;
  }
  return { ok: true };
}

function summarizePlan(doc: unknown): Record<string, number | unknown> {
  const items = (doc as { items?: Array<{ type: string; layers?: unknown[] }> }).items ?? [];
  let folders = 0,
    comps = 0,
    solids = 0,
    files = 0,
    layers = 0;
  for (const it of items) {
    if (it.type === "FolderItem") folders++;
    else if (it.type === "CompItem") {
      comps++;
      if (Array.isArray(it.layers)) layers += it.layers.length;
    } else if (it.type === "FootageItem") {
      const sk = (it as unknown as { sourceKind?: string }).sourceKind;
      if (sk === "solid") solids++;
      else if (sk === "file") files++;
    }
  }
  return { folders, comps, solids, files, layers };
}
