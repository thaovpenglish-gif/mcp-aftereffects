// The mailbox is the transport's trust boundary: dispatcher.jsx executes the
// `code` of any request it finds there, with no signature to check and no
// access to the capability policy. These tests pin the two properties that
// keep that boundary meaningful — nothing we control writes into it, and a
// mailbox anyone can write to is reported rather than used silently.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  RUNTIME_DIR,
  rejectedOutputPath,
  runtimeDirRefusal,
  uncheckedMailboxAclWarning,
  unsafePointerDirWarning,
  unsafeRuntimeDirWarning,
} from "../src/config.js";
import { getOp } from "../src/registry.js";
import { projectExportTool } from "../src/tools/project-export.js";
import { renderFrameTool } from "../src/tools/render-frame.js";
import "../src/operations/index.js";
import { nullTransport } from "./helpers/null-transport.js";

function errorCode(res: { structuredContent?: unknown }): string | undefined {
  const structured = (res.structuredContent ?? {}) as { error?: { code?: string } };
  return structured.error?.code;
}

describe("output paths cannot target the mailbox", () => {
  const inside = path.join(RUNTIME_DIR, "request-planted.json");

  it("ae_render_frame refuses, without contacting AE", async () => {
    const transport = nullTransport();
    const res = await renderFrameTool.handler(
      { compNameOrId: "Main", time: 0, outPath: inside },
      transport,
    );
    expect(res.isError).toBe(true);
    expect(errorCode(res)).toBe("FORBIDDEN");
    expect(transport.calls).toHaveLength(0);
  });

  it("ae_project_export_json refuses, without contacting AE", async () => {
    const transport = nullTransport();
    const res = await projectExportTool.handler({ outPath: inside }, transport);
    expect(res.isError).toBe(true);
    expect(errorCode(res)).toBe("FORBIDDEN");
    expect(transport.calls).toHaveLength(0);
  });

  it("the render.frame operation refuses too — batching is not a way around it", () => {
    const jsx = getOp("render.frame")!.toJsx({ comp: "Main", time: 0, outPath: inside });
    expect(jsx).toContain("IPC mailbox");
    expect(jsx).not.toContain("saveFrameToPng");
  });

  it("still allows ordinary paths", async () => {
    const transport = nullTransport();
    const outside = path.join(os.tmpdir(), "mcp-ae-check.png");
    // Even with the temp dir (the mailbox's parent) on the allow-list, the
    // mailbox itself stays refused — the tests above — while siblings pass.
    process.env.AE_MCP_ALLOWED_DIRS = os.tmpdir();
    let res;
    try {
      res = await renderFrameTool.handler(
        { compNameOrId: "Main", time: 0, outPath: outside },
        transport,
      );
    } finally {
      delete process.env.AE_MCP_ALLOWED_DIRS;
    }
    expect(errorCode(res)).toBeUndefined();
    expect(transport.calls).toHaveLength(1);
  });

  it("is not fooled by traversal back into the mailbox", () => {
    const traversal = path.join(RUNTIME_DIR, "..", "runtime", "request-x.json");
    expect(rejectedOutputPath(traversal)).not.toBeNull();
  });
});

describe("mailbox permission check", () => {
  it("passes a private directory", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-ae-perm-"));
    try {
      chmodSync(dir, 0o700);
      expect(unsafeRuntimeDirWarning(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("flags a world-writable directory", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-ae-perm-"));
    try {
      chmodSync(dir, 0o777);
      const warning = unsafeRuntimeDirWarning(dir);
      expect(warning).toContain("world-writable");
      expect(warning).toContain("chmod 700");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says nothing about a directory that does not exist", () => {
    expect(unsafeRuntimeDirWarning(path.join(os.tmpdir(), "mcp-ae-absent-xyz"))).toBeNull();
  });
});

// The pointer directory is the same boundary one level up: dispatcher.jsx reads
// runtime-dir.txt from it and searches the directory it names FIRST, so writing
// there redirects After Effects at a mailbox of the writer's choosing — a
// private mailbox does not help.
describe("pointer directory permission check", () => {
  it("passes a private directory", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-ae-ptr-"));
    try {
      chmodSync(dir, 0o700);
      expect(unsafePointerDirWarning(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("flags a world-writable directory", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-ae-ptr-"));
    try {
      chmodSync(dir, 0o777);
      const warning = unsafePointerDirWarning(dir);
      expect(warning).toContain("world-writable");
      expect(warning).toContain("runtime-dir.txt");
      expect(warning).toContain("chmod 700");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says nothing about a directory that does not exist", () => {
    expect(unsafePointerDirWarning(path.join(os.tmpdir(), "mcp-ae-absent-xyz"))).toBeNull();
  });
});

// Windows carries the private-mailbox property in the %TEMP% ACL, which Node
// cannot read — so the mode checks above return null there and print nothing.
// For the default mailbox that silence is correct; for a custom one it would
// read as "checked, and fine", which is the case this warning covers.
describe("unverified Windows ACL", () => {
  it("says nothing about the default mailbox", () => {
    expect(uncheckedMailboxAclWarning("win32")).toBeNull();
    expect(uncheckedMailboxAclWarning("darwin")).toBeNull();
  });

  it("flags a custom mailbox on Windows only", async () => {
    process.env.AE_MCP_RUNTIME_DIR = path.join(os.tmpdir(), "mcp-ae-test-acl");
    try {
      vi.resetModules();
      const mod = await import("../src/config.js");
      const warning = mod.uncheckedMailboxAclWarning("win32");
      expect(warning).toContain("AE_MCP_RUNTIME_DIR");
      expect(warning).toContain("not verified");
      // POSIX has the mode check, so it says nothing extra there.
      expect(mod.uncheckedMailboxAclWarning("darwin")).toBeNull();
      expect(mod.uncheckedMailboxAclWarning("linux")).toBeNull();
    } finally {
      delete process.env.AE_MCP_RUNTIME_DIR;
      vi.resetModules();
    }
  });
});

describe.skipIf(process.platform === "win32")("unsafe AE_MCP_RUNTIME_DIR refuses to start", () => {
  const custom = { isCustom: true };

  it("accepts a private directory owned by the current user", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-ae-rt-"));
    try {
      chmodSync(dir, 0o700);
      expect(runtimeDirRefusal(dir, custom)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a world-writable or group-writable directory", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-ae-rt-"));
    try {
      chmodSync(dir, 0o777);
      const world = runtimeDirRefusal(dir, custom);
      expect(world).toContain("world-writable");
      expect(world).toContain("AE_MCP_RUNTIME_DIR");
      chmodSync(dir, 0o770);
      expect(runtimeDirRefusal(dir, custom)).toContain("group-writable");
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a directory owned by someone else", () => {
    // /usr is root-owned and not world-writable: only the owner check fires.
    expect(runtimeDirRefusal("/usr", custom)).toContain("not the current user");
  });

  it("refuses a shared temp root itself", () => {
    expect(runtimeDirRefusal("/tmp", custom)).toContain("shared temp directory");
    expect(runtimeDirRefusal("/var/tmp", custom)).toContain("shared temp directory");
  });

  it("under a shared temp root, needs a per-user subdir that is ours and mode 700", () => {
    // A scratch dir stands in for /tmp so the test creates nothing there.
    const shared = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mcp-ae-shared-")));
    const probe = { isCustom: true, sharedRoots: [shared] };
    try {
      const perUser = path.join(shared, "me");
      mkdirSync(perUser, { mode: 0o700 });
      chmodSync(perUser, 0o700);
      expect(runtimeDirRefusal(path.join(perUser, "runtime"), probe)).toBeNull();
      chmodSync(perUser, 0o755);
      expect(runtimeDirRefusal(path.join(perUser, "runtime"), probe)).toContain("mode 700");
      chmodSync(perUser, 0o700);
      expect(runtimeDirRefusal(path.join(perUser, "runtime"), { ...probe, uid: 987654 })).toContain(
        "not the current user",
      );
    } finally {
      rmSync(shared, { recursive: true, force: true });
    }
  });

  it("allows a not-yet-existing per-user subdir under /tmp (created 0700 by the transport)", () => {
    expect(runtimeDirRefusal(`/tmp/mcp-ae-absent-${process.pid}-xyz/runtime`, custom)).toBeNull();
  });

  it("follows symlinks before judging", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-ae-rt-"));
    try {
      symlinkSync("/usr", path.join(dir, "link"));
      expect(runtimeDirRefusal(path.join(dir, "link"), custom)).toContain("not the current user");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the transport refuses the directory and creates or writes nothing in it", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-ae-rt-"));
    chmodSync(dir, 0o777);
    process.env.AE_MCP_RUNTIME_DIR = dir;
    try {
      vi.resetModules();
      const { FileIpcTransport } = await import("../src/transport/FileIpcTransport.js");
      const transport = new FileIpcTransport({ instance: null });
      expect(transport.startupRefusal).toContain("world-writable");
      const res = await transport.execute({ code: "return 1;", label: "t" });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("AE_MCP_RUNTIME_DIR");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      delete process.env.AE_MCP_RUNTIME_DIR;
      vi.resetModules();
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("only applies to an AE_MCP_RUNTIME_DIR override", () => {
    expect(runtimeDirRefusal("/tmp", { isCustom: false })).toBeNull();
  });
});
