// Path policy — which files the server (and After Effects on its behalf) may
// read or write when a tool or operation is handed a path.
//
//   AE_MCP_ALLOWED_DIRS=/abs/a:/abs/b:~/c   — allow-list, separated by the
//   platform path delimiter (':' on macOS, ';' on Windows)
//   (default: ~/Documents, ~/Desktop, ~/Downloads, ~/Movies, ~/Pictures)
//
// Every caller-supplied file path — project open/save, footage import and
// relink, presets, swatches, render outputs, JSON export/import, instance
// project copies — goes through `checkPath` on the Node side BEFORE any request
// is built. A path given to AE is resolved there by ExtendScript, which knows
// nothing about this policy, so the check must happen here and the CANONICAL
// path (symlinks and `..` resolved) is what gets handed on; AE never sees the
// spelling the model wrote.
//
// Why: the model choosing these paths can be steered by text it reads
// (comments in a project, layer names, an imported JSON document). Without a
// boundary, "export the project to ~/.zshrc" or "save as ~/Library/LaunchAgents/x.plist"
// is one tool call away.
//
// Not covered on purpose: the internal IPC mailbox (the transport's own
// files), which is refused outright for caller-supplied paths instead.

import { existsSync, lstatSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { RUNTIME_DIR, RUNTIME_ROOT } from "./config.js";
import type { Operation } from "./registry.js";

export const ALLOWED_DIRS_ENV = "AE_MCP_ALLOWED_DIRS";

/** Default allow-list, relative to the user's home directory. */
export const DEFAULT_ALLOWED_SUBDIRS = ["Documents", "Desktop", "Downloads", "Movies", "Pictures"];

export type PathAccess = "read" | "write";

/** A path-carrying parameter of an operation, checked centrally by ae_do / batch.run. */
export interface PathParam {
  /** Top-level parameter name. */
  name: string;
  access: PathAccess;
}

export type PathCheck = { ok: true; path: string } | { ok: false; error: string; hint: string };

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME && env.HOME.trim() ? env.HOME : os.homedir();
}

/** Expand a leading `~` / `~/` to the home directory. `~user` is not supported. */
export function expandHome(p: string, env: NodeJS.ProcessEnv = process.env): string {
  if (p === "~") return homeDir(env);
  if (p.startsWith("~/")) return path.join(homeDir(env), p.slice(2));
  return p;
}

/**
 * Resolve `abs` to the path the OS would actually touch: realpath of the path
 * itself when it exists, else realpath of the nearest existing ancestor plus
 * the not-yet-existing remainder. Throws on a dangling symlink — writing
 * through one would land wherever it points, which nothing here could check.
 */
export function canonicalize(abs: string): string {
  const resolved = path.resolve(abs);
  const missing: string[] = [];
  let cur = resolved;
  for (;;) {
    let isLink = false;
    let present = false;
    try {
      isLink = lstatSync(cur).isSymbolicLink();
      present = true;
    } catch {
      present = false;
    }
    if (present) {
      if (isLink && !existsSync(cur)) {
        throw new Error(`${cur} is a dangling symbolic link`);
      }
      const real = realpathSync.native(cur);
      return missing.length > 0 ? path.join(real, ...missing) : real;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return resolved; // nothing exists at all (cannot happen for "/")
    missing.unshift(path.basename(cur));
    cur = parent;
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The configured allow-list, canonicalized. Read at call time so a test (or a
 * restarted server) sees the current environment. Entries that are empty or
 * not absolute after `~` expansion are dropped; when the variable is set but
 * nothing usable is left, the list is empty and every path is refused — a
 * typo fails closed, not open.
 */
export function allowedRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[ALLOWED_DIRS_ENV];
  const entries =
    raw !== undefined && raw.trim() !== ""
      ? raw.split(path.delimiter).map((s) => s.trim())
      : DEFAULT_ALLOWED_SUBDIRS.map((d) => path.join(homeDir(env), d));
  const roots: string[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    const expanded = expandHome(entry, env);
    if (!path.isAbsolute(expanded)) continue;
    let root: string;
    try {
      root = canonicalize(expanded);
    } catch {
      continue;
    }
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}

function mailboxRoots(): string[] {
  const out = new Set<string>();
  for (const dir of [RUNTIME_DIR, RUNTIME_ROOT]) {
    out.add(path.resolve(dir));
    try {
      out.add(canonicalize(dir));
    } catch {
      /* unresolvable — the lexical form above still counts */
    }
  }
  return [...out];
}

function hintFor(roots: string[]): string {
  return (
    `Allowed directories: ${roots.length > 0 ? roots.join(", ") : "(none — the allow-list is empty)"}. ` +
    `Use a path inside one of them, or have the USER widen ${ALLOWED_DIRS_ENV} (colon-separated absolute paths) ` +
    "in the MCP server's environment and restart it."
  );
}

/**
 * Check one caller-supplied path against the allow-list. On success returns
 * the canonical absolute path — use THAT, not the input, for the actual I/O
 * (or hand it to AE), so the file checked is the file touched.
 */
export function checkPath(
  raw: unknown,
  access: PathAccess,
  label = "path",
  env: NodeJS.ProcessEnv = process.env,
): PathCheck {
  const roots = allowedRoots(env);
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, error: `${label} must be a non-empty string`, hint: hintFor(roots) };
  }
  if (raw.includes("\0")) {
    return { ok: false, error: `${label} contains a NUL byte`, hint: hintFor(roots) };
  }
  const expanded = expandHome(raw.trim(), env);
  if (!path.isAbsolute(expanded)) {
    return {
      ok: false,
      error: `${label} must be an absolute path, got: ${raw}`,
      hint: hintFor(roots),
    };
  }
  let canonical: string;
  try {
    canonical = canonicalize(expanded);
  } catch (err) {
    return {
      ok: false,
      error: `${label} cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
      hint: hintFor(roots),
    };
  }
  for (const box of mailboxRoots()) {
    if (isInside(box, canonical)) {
      return {
        ok: false,
        error:
          `${label} is inside the mcp-aftereffects IPC mailbox (${box}). ` +
          "That directory is the transport's trust boundary — pick a path outside it.",
        hint: hintFor(roots),
      };
    }
  }
  if (!roots.some((root) => isInside(root, canonical))) {
    return {
      ok: false,
      error:
        `${label} ${canonical === path.resolve(expanded) ? canonical : `${raw} (resolves to ${canonical})`} ` +
        `is outside the directories this server may ${access === "write" ? "write to" : "read from"} ` +
        `(set by ${ALLOWED_DIRS_ENV})`,
      hint: hintFor(roots),
    };
  }
  return { ok: true, path: canonical };
}

export type PathPolicyResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; param: string; error: string; hint: string };

/**
 * Apply the path policy to an operation's declared path parameters. Absent
 * (undefined / null) parameters are skipped — "omit to use AE's default" stays
 * valid. On success the returned args carry the canonical paths.
 */
export function applyPathPolicy(op: Operation, args: Record<string, unknown>): PathPolicyResult {
  if (!op.pathParams || op.pathParams.length === 0) return { ok: true, args };
  const out: Record<string, unknown> = { ...args };
  for (const param of op.pathParams) {
    const value = out[param.name];
    if (value === undefined || value === null) continue;
    const check = checkPath(value, param.access, `${op.name}: ${param.name}`);
    if (!check.ok) return { ok: false, param: param.name, error: check.error, hint: check.hint };
    out[param.name] = check.path;
  }
  return { ok: true, args: out };
}

/** One-line description for the startup banner. */
export function pathPolicySummary(): string {
  const roots = allowedRoots();
  return `allowed dirs=${roots.length > 0 ? roots.join("|") : "(none)"}`;
}
