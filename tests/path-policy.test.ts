// Path policy (src/path-policy.ts): every caller-supplied file path is checked
// against AE_MCP_ALLOWED_DIRS on the Node side, canonicalized, and refused when
// it leaves the allow-list — by `..`, by a symlink, or by simply pointing
// elsewhere. Plus the places it is wired in: ae_do, batch.run, the document
// tools, render.variants / render.set_om_settings, and instance.start.

import {
  mkdirSync,
  mkdtempSync,
  promises as fs,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RUNTIME_DIR } from "../src/config.js";
import { ALLOWED_DIRS_ENV, allowedRoots, applyPathPolicy, checkPath } from "../src/path-policy.js";
import { getOp } from "../src/registry.js";
import { doTool } from "../src/tools/do.js";
import { projectExportTool } from "../src/tools/project-export.js";
import { projectImportTool } from "../src/tools/project-import.js";
import { renderFrameTool } from "../src/tools/render-frame.js";
import { saveProjectTool } from "../src/tools/save-project.js";
import "../src/operations/index.js";
import { nullTransport } from "./helpers/null-transport.js";

const OK_RESPONSE = { result: { result: { ok: true }, context: {} } };

let base: string; // real (symlink-free) scratch root
let allowed: string; // the allow-listed directory
let outside: string; // a sibling that is NOT allow-listed

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mcp-ae-paths-")));
  allowed = path.join(base, "allowed");
  outside = path.join(base, "outside");
  mkdirSync(allowed);
  mkdirSync(outside);
  process.env[ALLOWED_DIRS_ENV] = allowed;
});

afterEach(() => {
  delete process.env[ALLOWED_DIRS_ENV];
  rmSync(base, { recursive: true, force: true });
});

function code(res: { structuredContent?: unknown }): string | undefined {
  return (res.structuredContent as { error?: { code?: string } } | undefined)?.error?.code;
}
function message(res: { structuredContent?: unknown }): string {
  return (
    (res.structuredContent as { error?: { message?: string } } | undefined)?.error?.message ?? ""
  );
}

describe("checkPath", () => {
  it("accepts an existing file inside an allowed directory and returns its canonical path", () => {
    const file = path.join(allowed, "a.aep");
    writeFileSync(file, "x");
    expect(checkPath(file, "read")).toEqual({ ok: true, path: file });
  });

  it("accepts a not-yet-existing file (and missing parent dirs) inside an allowed directory", () => {
    const file = path.join(allowed, "new", "deeper", "out.png");
    expect(checkPath(file, "write")).toEqual({ ok: true, path: file });
  });

  it("rejects a path outside the allow-list and names the env var", () => {
    const res = checkPath(path.join(outside, "x.json"), "write");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("outside");
    expect(res.error).toContain(ALLOWED_DIRS_ENV);
    expect(res.hint).toContain(ALLOWED_DIRS_ENV);
    expect(res.hint).toContain(allowed);
  });

  it("rejects the typical injected targets (~/.zshrc, LaunchAgents)", () => {
    expect(checkPath("~/.zshrc", "write").ok).toBe(false);
    expect(checkPath(path.join(os.homedir(), "Library/LaunchAgents/x.plist"), "write").ok).toBe(
      false,
    );
  });

  it("rejects `..` traversal out of an allowed directory", () => {
    const res = checkPath(path.join(allowed, "..", "outside", "x.png"), "write");
    expect(res.ok).toBe(false);
    // …but `..` that stays inside is fine, and comes back normalized.
    const inner = checkPath(path.join(allowed, "a", "..", "b.png"), "write");
    expect(inner).toEqual({ ok: true, path: path.join(allowed, "b.png") });
  });

  it("rejects a symlinked directory inside the allow-list that points outside", () => {
    symlinkSync(outside, path.join(allowed, "link"));
    const res = checkPath(path.join(allowed, "link", "x.png"), "write");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(`resolves to ${path.join(outside, "x.png")}`);
  });

  it("rejects a symlinked file inside the allow-list whose target is outside", () => {
    const target = path.join(outside, "secret.txt");
    writeFileSync(target, "secret");
    symlinkSync(target, path.join(allowed, "innocent.json"));
    expect(checkPath(path.join(allowed, "innocent.json"), "read").ok).toBe(false);
    expect(checkPath(path.join(allowed, "innocent.json"), "write").ok).toBe(false);
  });

  it("rejects a symlink then `..` (link/../x resolves through the link target)", () => {
    mkdirSync(path.join(outside, "deep"));
    symlinkSync(path.join(outside, "deep"), path.join(allowed, "deep"));
    // Lexically this is allowed/x.png; whatever form wins, the result must be inside.
    const res = checkPath(path.join(allowed, "deep", "..", "x.png"), "write");
    if (res.ok) expect(res.path.startsWith(allowed + path.sep)).toBe(true);
  });

  it("rejects a dangling symlink (writing through it would land at its target)", () => {
    symlinkSync(path.join(outside, "not-there.txt"), path.join(allowed, "dangling.txt"));
    const res = checkPath(path.join(allowed, "dangling.txt"), "write");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("dangling");
  });

  it("rejects relative paths, empty strings, non-strings and NUL bytes", () => {
    expect(checkPath("relative/x.png", "write").ok).toBe(false);
    expect(checkPath("", "write").ok).toBe(false);
    expect(checkPath(42, "write").ok).toBe(false);
    expect(checkPath(path.join(allowed, "a\0b"), "write").ok).toBe(false);
  });

  it("refuses the IPC mailbox even when its parent directory is allow-listed", () => {
    process.env[ALLOWED_DIRS_ENV] = path.dirname(path.dirname(RUNTIME_DIR));
    const res = checkPath(path.join(RUNTIME_DIR, "request-x.json"), "write");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("IPC mailbox");
  });
});

describe("allowedRoots / AE_MCP_ALLOWED_DIRS", () => {
  it("defaults to ~/Documents, ~/Desktop, ~/Downloads, ~/Movies, ~/Pictures", () => {
    const home = path.join(base, "home");
    mkdirSync(home);
    const roots = allowedRoots({ HOME: home });
    expect(roots).toEqual(
      ["Documents", "Desktop", "Downloads", "Movies", "Pictures"].map((d) => path.join(home, d)),
    );
  });

  it("takes a colon-separated override with ~ expansion and ignores relative entries", () => {
    const home = path.join(base, "home");
    mkdirSync(path.join(home, "Work"), { recursive: true });
    const env = {
      HOME: home,
      [ALLOWED_DIRS_ENV]: [`~/Work`, "relative/dir", outside, ""].join(path.delimiter),
    };
    expect(allowedRoots(env)).toEqual([path.join(home, "Work"), outside]);
    expect(checkPath(path.join(outside, "x.png"), "write", "p", env).ok).toBe(true);
    expect(checkPath(path.join(allowed, "x.png"), "write", "p", env).ok).toBe(false);
  });

  it("fails closed when the variable is set but nothing usable is left", () => {
    const env = { HOME: base, [ALLOWED_DIRS_ENV]: "relative-only" };
    expect(allowedRoots(env)).toEqual([]);
    expect(checkPath(path.join(allowed, "x.png"), "write", "p", env).ok).toBe(false);
  });

  it("canonicalizes the roots themselves (a symlinked root admits its real target)", () => {
    const linkRoot = path.join(base, "root-link");
    symlinkSync(allowed, linkRoot);
    process.env[ALLOWED_DIRS_ENV] = linkRoot;
    expect(checkPath(path.join(allowed, "x.png"), "write").ok).toBe(true);
    expect(checkPath(path.join(linkRoot, "x.png"), "write")).toEqual({
      ok: true,
      path: path.join(allowed, "x.png"),
    });
  });
});

describe("operations declare their path parameters", () => {
  const EXPECTED: Record<string, string[]> = {
    "project.open": ["path"],
    "project.import_file": ["path"],
    "project.parse_swatch": ["path"],
    "project.set_default_import_folder": ["path"],
    "project.merge": ["path"],
    "footage.replace": ["path"],
    "footage.set_proxy": ["path"],
    "layer.apply_preset": ["path"],
    "egp.export_mogrt": ["path"],
    "render.add_to_queue": ["outputPath"],
    "render.set_output": ["outputPath"],
    "render.variants": ["outputPath"],
    "render.frame": ["outPath"],
    "instance.start": ["project", "copyFrom", "copyTo"],
  };

  it("lists every file-path parameter", () => {
    for (const [name, params] of Object.entries(EXPECTED)) {
      const declared = (getOp(name)?.pathParams ?? []).map((p) => p.name);
      expect(declared, name).toEqual(params);
    }
  });

  it("applyPathPolicy skips absent params and canonicalizes present ones", () => {
    const op = getOp("footage.set_proxy")!;
    expect(applyPathPolicy(op, { item: 1, path: null })).toEqual({
      ok: true,
      args: { item: 1, path: null },
    });
    const res = applyPathPolicy(op, { item: 1, path: path.join(allowed, "a", "..", "p.mov") });
    expect(res).toEqual({ ok: true, args: { item: 1, path: path.join(allowed, "p.mov") } });
  });
});

describe("ae_do / batch.run enforce the policy before anything reaches AE", () => {
  it("ae_do refuses project.open outside the allow-list", async () => {
    const transport = nullTransport(OK_RESPONSE);
    const res = await doTool.handler(
      { operation: "project.open", args: { path: path.join(outside, "x.aep") } },
      transport,
    );
    expect(res.isError).toBe(true);
    expect(code(res)).toBe("FORBIDDEN");
    expect(message(res)).toContain(ALLOWED_DIRS_ENV);
    expect(transport.calls).toHaveLength(0);
  });

  it("ae_do hands AE the canonical path, not the caller's spelling", async () => {
    const transport = nullTransport(OK_RESPONSE);
    await doTool.handler(
      {
        operation: "project.import_file",
        args: { path: path.join(allowed, "sub", "..", "clip.mov") },
      },
      transport,
    );
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0].code).toContain(JSON.stringify(path.join(allowed, "clip.mov")));
    expect(transport.calls[0].code).not.toContain("sub");
  });

  it("ae_do refuses a render.frame outPath that escapes via symlink", async () => {
    symlinkSync(outside, path.join(allowed, "link"));
    const transport = nullTransport(OK_RESPONSE);
    const res = await doTool.handler(
      {
        operation: "render.frame",
        args: { comp: "Main", time: 0, outPath: path.join(allowed, "link", "f.png") },
      },
      transport,
    );
    expect(code(res)).toBe("FORBIDDEN");
    expect(transport.calls).toHaveLength(0);
  });

  it("batch.run rejects the offending child and keeps its siblings", () => {
    const jsx = getOp("batch.run")!.toJsx({
      ops: [
        { operation: "layer.create_null", args: { comp: "Main" } },
        { operation: "layer.apply_preset", args: { comp: "Main", layer: 1, path: "/etc/x.ffx" } },
      ],
    });
    expect(jsx).toContain("addNull");
    expect(jsx).toContain(ALLOWED_DIRS_ENV);
    expect(jsx).not.toContain("applyPreset(_f)");
  });
});

describe("render outputs", () => {
  const variants = [{ name: "A", sets: [] }];

  it("render.variants expands each output path in Node and checks it", () => {
    const ok = getOp("render.variants")!.toJsx({
      comp: "Main",
      variants: [...variants, { name: "B", sets: [] }],
      outputPath: path.join(allowed, "{name}.mov"),
    });
    expect(ok).toContain(JSON.stringify(path.join(allowed, "A.mov")));
    expect(ok).toContain(JSON.stringify(path.join(allowed, "B.mov")));
  });

  it("render.variants refuses a variant name that walks out of the directory", () => {
    const jsx = getOp("render.variants")!.toJsx({
      comp: "Main",
      variants: [{ name: "..", sets: [] }],
      outputPath: path.join(allowed, "{name}", "out.mov"),
    });
    expect(jsx).toContain("return { ok: false");
    expect(jsx).toContain(ALLOWED_DIRS_ENV);
  });

  it("render.set_om_settings checks Output File Info and refuses its partial forms", () => {
    const op = getOp("render.set_om_settings")!;
    const bad = op.toJsx({ settings: { "Output File Info": { "Full Flat Path": "/etc/x.mov" } } });
    expect(bad).toContain(ALLOWED_DIRS_ENV);
    expect(bad).not.toContain("setSettings(");
    const partial = op.toJsx({ settings: { "Output File Info": { "Base Path": allowed } } });
    expect(partial).toContain("not accepted");
    const good = op.toJsx({
      settings: {
        Format: "PNG Sequence",
        "Output File Info": { "Full Flat Path": path.join(allowed, "x.png") },
      },
    });
    expect(good).toContain("setSettings(");
    expect(good).toContain(JSON.stringify(path.join(allowed, "x.png")));
  });
});

describe("document tools", () => {
  it("ae_render_frame refuses an outPath outside the allow-list", async () => {
    const transport = nullTransport();
    const res = await renderFrameTool.handler(
      { compNameOrId: "Main", time: 0, outPath: path.join(outside, "f.png") },
      transport,
    );
    expect(code(res)).toBe("FORBIDDEN");
    expect(transport.calls).toHaveLength(0);
  });

  it("ae_save_project refuses Save As outside the allow-list and passes the canonical path inside", async () => {
    const refused = nullTransport();
    const res = await saveProjectTool.handler({ path: path.join(outside, "p.aep") }, refused);
    expect(code(res)).toBe("FORBIDDEN");
    expect(refused.calls).toHaveLength(0);

    const transport = nullTransport({ result: { ok: true, saved: true } });
    await saveProjectTool.handler({ path: path.join(allowed, "x", "..", "p.aep") }, transport);
    expect(transport.calls[0].code).toContain(JSON.stringify(path.join(allowed, "p.aep")));
  });

  it("ae_project_export_json refuses ~/.zshrc-style targets without contacting AE", async () => {
    const transport = nullTransport();
    const res = await projectExportTool.handler(
      { outPath: path.join(outside, ".zshrc") },
      transport,
    );
    expect(code(res)).toBe("FORBIDDEN");
    expect(transport.calls).toHaveLength(0);
    await expect(fs.access(path.join(outside, ".zshrc"))).rejects.toThrow();
  });

  it("ae_project_export_json writes inside the allow-list", async () => {
    const transport = nullTransport({ result: { items: [] } });
    const out = path.join(allowed, "export.json");
    const res = await projectExportTool.handler({ outPath: out }, transport);
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ items: [] });
  });

  it("ae_project_import_json refuses an inPath outside the allow-list", async () => {
    const target = path.join(outside, "doc.json");
    writeFileSync(target, "{}");
    const transport = nullTransport();
    const res = await projectImportTool.handler({ inPath: target }, transport);
    expect(code(res)).toBe("FORBIDDEN");
    expect(transport.calls).toHaveLength(0);
  });

  it("ae_project_import_json never echoes the content of a non-JSON file", async () => {
    const file = path.join(allowed, "not-json.txt");
    writeFileSync(file, "SECRET-TOKEN-abc123 and more text");
    const res = await projectImportTool.handler({ inPath: file }, nullTransport());
    expect(res.isError).toBe(true);
    const text = JSON.stringify(res);
    expect(text).not.toContain("SECRET");
    expect(text).toContain("not a valid JSON document");
  });

  it("ae_project_import_json refuses footage file references outside the allow-list", async () => {
    const transport = nullTransport({ result: { ok: true } });
    const doc = {
      version: 1,
      items: [
        { id: 1, name: "clip", type: "FootageItem", sourceKind: "file", file: "/etc/passwd" },
      ],
    };
    const res = await projectImportTool.handler({ json: doc, skipValidation: true }, transport);
    expect(code(res)).toBe("FORBIDDEN");
    expect(message(res)).toContain("items[0]");
    expect(transport.calls).toHaveLength(0);
  });
});

async function runStart(args: Record<string, unknown>) {
  return (await getOp("instance.start")!.run!(args, nullTransport())) as {
    ok: boolean;
    error?: string;
    errorCode?: string;
  };
}

describe("instance.start copy", () => {
  it("refuses a copyFrom or copyTo outside the allow-list", async () => {
    const src = path.join(allowed, "main.aep");
    writeFileSync(src, "aep");
    const out = await runStart({
      name: "w1",
      copyFrom: src,
      copyTo: path.join(outside, "copy.aep"),
    });
    expect(out.errorCode).toBe("FORBIDDEN");
    const foreign = path.join(outside, "main.aep");
    writeFileSync(foreign, "aep");
    expect((await runStart({ name: "w1", copyFrom: foreign })).errorCode).toBe("FORBIDDEN");
    expect((await runStart({ name: "w1", project: foreign })).errorCode).toBe("FORBIDDEN");
  });

  it("refuses to overwrite an existing file that is not a .aep", async () => {
    const src = path.join(allowed, "main.aep");
    writeFileSync(src, "aep");
    const victim = path.join(allowed, "notes.txt");
    writeFileSync(victim, "keep me");
    const out = await runStart({ name: "w1", copyFrom: src, copyTo: victim });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("refusing to overwrite");
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });
});
