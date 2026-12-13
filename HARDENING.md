# Hardening notes (fork)

This fork narrows what a model driving the server can do to the file system and to After Effects' own configuration. The model picks paths and arguments, and text it reads (layer names, comments, an imported JSON document) can steer it. Without limits, "export the project to `~/.zshrc`" is one tool call.

## What changed and why

| Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Why                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Path allow-list** (`src/path-policy.ts`). Every file path a tool or operation receives is resolved on the Node side before any request is built: `~` is expanded, `..` is resolved, symlinks are followed with `realpath` (for a new file, the realpath of the nearest existing parent). A path outside the allowed directories is refused with an error that names `AE_MCP_ALLOWED_DIRS`. Dangling symlinks and the internal IPC mailbox are always refused. AE only receives the canonical path. | ExtendScript opens whatever path it is given and knows nothing about policy, so the check has to happen before the request. |
| **Read-only mode blocks `ae_project_export_json`.** It now counts as a write.                                                                                                                                                                                                                                                                                                                                                                                                                        | It creates or overwrites a file on disk. In read-only mode the tool is withheld, including its inline (no `outPath`) form.  |
| **`instance.start` copies are checked.** `copyFrom`, `copyTo` (including the default next to the source) and `project` go through the allow-list. An existing destination is overwritten only if it is a `.aep`.                                                                                                                                                                                                                                                                                     | Before, the copy could write any file to any path and overwrite what was there.                                             |
| **Preference writes are opt-in.** `pref.set`, `pref.delete` and `pref.set_setting` are refused (and hidden from `ae_catalog`) unless `AE_MCP_ENABLE_PREFS=1`. `pref.get` and `pref.get_setting` still work.                                                                                                                                                                                                                                                                                          | `confirm: true` is a flag the model sets itself. Preferences include AE's scripting-security switches.                      |
| **Unsafe `AE_MCP_RUNTIME_DIR` stops the server.** The server refuses to start if the directory is group- or world-writable, owned by someone else, the shared temp directory itself, or under `/tmp`, `/private/tmp` or `/var/tmp` without a per-user subdirectory you own with mode `0700`. Symlinks are resolved first. Before this change it only printed a warning.                                                                                                                              | Anyone who can write to the mailbox can run code inside After Effects.                                                      |
| **`install-agent` needs `--yes`.** It prints a warning first and installs nothing without `--yes` (or `AE_MCP_INSTALL_AGENT_YES=1`). `--dry-run` works without it. What gets installed is unchanged.                                                                                                                                                                                                                                                                                                 | The Startup stub runs at every After Effects launch, whether or not this server is in use.                                  |
| **`ae_project_import_json` no longer echoes file content.** JSON parse errors report only the byte offset. Footage file paths inside the document go through the allow-list. The file must be 256 MiB or smaller.                                                                                                                                                                                                                                                                                    | V8's parse error quotes the start of the input, so pointing `inPath` at any file leaked its first bytes.                    |

### Paths now covered by the policy

- **Tools:**
  - `ae_save_project` (`path`)
  - `ae_project_export_json` (`outPath`)
  - `ae_project_import_json` (`inPath`, plus footage `file` entries in the document)
  - `ae_render_frame` (`outPath`, `contactSheet.outPath`)
- **Operations** (through `ae_do` and `batch.run`):
  - `project.open`, `project.import_file`, `project.merge`, `project.parse_swatch`, `project.set_default_import_folder`
  - `footage.replace`, `footage.set_proxy`
  - `layer.apply_preset`
  - `egp.export_mogrt`
  - `render.frame`, `render.add_to_queue`, `render.set_output`
  - `render.variants`: every expanded `{name}`/`{index}` path is checked
  - `render.set_om_settings`: only `"Output File Info" → "Full Flat Path"` is accepted, and it is checked
  - `instance.start` (`project`, `copyFrom`, `copyTo`)

New operations declare file parameters in `pathParams` (see `src/registry.ts`).

## Environment variables

| Variable                  | Default                                                 | Effect                                                                                                                                                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AE_MCP_ALLOWED_DIRS`     | `~/Documents:~/Desktop:~/Downloads:~/Movies:~/Pictures` | Colon-separated absolute paths (`~` is expanded; Windows uses `;`). These are the only places the server may read or write files. If the variable is set but has no usable entry, every path is refused.                                                                                    |
| `AE_MCP_ENABLE_PREFS`     | off                                                     | Set to `1` to allow `pref.set`, `pref.delete` and `pref.set_setting`. These still require `confirm: true`.                                                                                                                                                                                  |
| `AE_MCP_ENABLE_EVAL`      | off                                                     | Set to `1` to allow `eval.run`, which runs arbitrary ExtendScript with After Effects' full authority. Unchanged in this fork.                                                                                                                                                               |
| `AE_MCP_READONLY`         | off                                                     | Set to `1` and nothing may modify the project or write project files (`ae_save_project`, `ae_project_import_json` and `ae_project_export_json` are withheld). Overrides both opt-ins above. `ae_render_frame` and `render.frame` still write PNGs, and only inside the allowed directories. |
| `AE_MCP_ALLOW_CATEGORIES` | all                                                     | Comma-separated list of operation categories (for example `layer,keyframe,render`). Operations in other categories are refused.                                                                                                                                                             |

## The resident agent (`install-agent`)

Don't run `install-agent` unless you need to drive several After Effects instances at once (`AfterFX.exe -m`). A single running After Effects works without it. The agent is a script in AE's `Scripts/Startup` folder. It runs at every After Effects launch and polls a mailbox under your temp directory for the whole session. Any process running as your user that can write there can run ExtendScript in After Effects. If you installed it, remove it with `mcp-aftereffects uninstall-agent`.

## "Allow Scripts to Write Files and Access Network"

After Effects must have **Preferences → Scripting & Expressions → Allow Scripts to Write Files and Access Network** turned on. The server talks to AE through files, so it cannot work without it. Be aware that this setting applies to **every** script AE runs, not just this server's: startup scripts, ScriptUI panels, and scripts inside `.ffx` presets or templates you open can then read and write any file your user can, open network sockets, and run shell commands (`system.callSystem`). The path allow-list limits what _this server_ asks AE to do. It doesn't sandbox AE. Only open projects, presets and scripts from sources you trust, and leave `AE_MCP_ENABLE_EVAL` off unless you need it.

## Build and run from source

Requires Node.js 24 or newer.

```bash
cd mcp-aftereffects
npm ci --ignore-scripts      # --ignore-scripts skips the lefthook "prepare" hook
npm run build                # tsc -> dist/
npm test                     # unit tests; suites that need After Effects are skipped
```

MCP client configuration (the entry point is `dist/index.js`, the package's `bin`):

```json
{
  "mcpServers": {
    "aftereffects": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/mcp-aftereffects/dist/index.js"],
      "env": {
        "AE_MCP_ALLOWED_DIRS": "/Users/you/Documents/AE:/Users/you/Movies"
      }
    }
  }
}
```

The `env` block is optional. Without it, the default directories apply.
