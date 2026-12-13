import { z } from "zod";

import { errorResult } from "../errors.js";
import { checkPath } from "../path-policy.js";
import { jsxVal } from "../registry.js";
import { defineTool, toMcpResult } from "./define-tool.js";

export const saveProjectTool = defineTool({
  name: "ae_save_project",
  title: "Save project",
  description: "Save the project. Pass `path` for Save As.",
  group: "document",
  // Overwrites the .aep on disk — not undoable with Ctrl+Z.
  blockedInReadOnly: true,
  effect: "destructive",
  inputShape: {
    path: z
      .string()
      .optional()
      .describe(
        "Optional absolute path to save the project to (Save As); must be inside AE_MCP_ALLOWED_DIRS. " +
          "If omitted, save to the existing path — errors if the project has never been saved.",
      ),
  },
  handler: async (args, transport) => {
    // Save As writes wherever it is told — check it on this side, then hand AE
    // the canonical path only.
    let savePath: string | null = null;
    if (args.path !== undefined && args.path !== "") {
      const check = checkPath(args.path, "write", "path");
      if (!check.ok) {
        return errorResult("FORBIDDEN", check.error, {
          details: { path: args.path },
          hint: check.hint,
        });
      }
      savePath = check.path;
    }
    const code = `
        var _path = ${jsxVal(savePath)};
        if (_path) {
            var f = new File(_path);
            app.project.save(f);
            return { ok: true, saved: true, path: f.fsName.replace(/\\\\/g, "/") };
        }
        if (!app.project.file) {
            return { ok: false, saved: false, error: "project has no existing path; pass 'path' to save as" };
        }
        app.project.save();
        return { ok: true, saved: true, path: app.project.file.fsName.replace(/\\\\/g, "/") };
    `;
    const result = await transport.execute({ code, label: "save_project" });
    return toMcpResult(result);
  },
});
