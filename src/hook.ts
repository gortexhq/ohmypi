// The hook bridge: `gortex hook --agent=oh-my-pi`. OMP has no declarative hook
// config, so each lifecycle event is sent as a JSON envelope on stdin and the
// BridgeDecision read back from stdout is applied.

import type { ExecFileOpts, ProcessDeps } from "./runtime.ts";

/** The decision shape Go writes back (`hooks.BridgeDecision`). */
export interface BridgeDecision {
  block?: boolean;
  reason?: string;
  additional_context?: string;
  orientation?: string;
  daemon_state?: "ready" | "indexing" | "unreachable";
}

/** The envelope the extension writes to the hook's stdin (`hooks.BridgeEvent`). */
export interface BridgeEnvelope {
  event: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
  session_id?: string;
  prompt?: string;
  is_gortex_tool?: boolean;
  record_only?: boolean;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
}

const HOOK_EXEC_OPTS: ExecFileOpts = {
  maxBuffer: 16 * 1024 * 1024,
  timeout: 5_000,
  windowsHide: true,
};

/**
 * Sends a normalized event envelope to `gortex hook --agent=oh-my-pi` and parses
 * the `BridgeDecision` written to stdout. Fail-open: any error, abort signal,
 * timeout, or non-object reply returns `{}` so a hook hiccup never disrupts OMP.
 */
export async function callHook(
  argv: string[],
  deps: ProcessDeps,
  envelope: BridgeEnvelope,
  signal?: AbortSignal,
): Promise<BridgeDecision> {
  const [bin, ...args] = argv;
  if (!bin) return {};
  try {
    const out = (
      await deps.execFile(bin, args, { ...HOOK_EXEC_OPTS, input: JSON.stringify(envelope), signal })
    ).trim();
    if (!out) return {};
    const decision: unknown = JSON.parse(out);
    return typeof decision === "object" && decision !== null && !Array.isArray(decision)
      ? (decision as BridgeDecision)
      : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// MCP tool identification & daemon version checks
// ---------------------------------------------------------------------------

export const MCP_SERVER_NAME = "gortex";

const MCP_TOOL_PREFIXES = [`mcp__${MCP_SERVER_NAME}__`, `mcp_${MCP_SERVER_NAME}_`, `mcp__${MCP_SERVER_NAME}_`];

/** Floor for the daemon version; older daemons lack `--agent=oh-my-pi` support. */
export const MIN_GORTEX_VERSION = "0.64.13";

export function isGortexToolName(name: string): boolean {
  for (const prefix of MCP_TOOL_PREFIXES) {
    if (name.startsWith(prefix)) return name.length > prefix.length;
  }
  return false;
}

export function bareToolName(name: string): string {
  for (const prefix of MCP_TOOL_PREFIXES) {
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  return name;
}

/**
 * Dotted-numeric comparison ignoring prerelease/build suffixes. Unparseable
 * segments count as 0 so unreadable versions never produce false positives.
 */
export function isBelowVersion(actual: string, floor: string): boolean {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/, "")
      .split(/[+-]/)[0]!
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(actual);
  const b = parse(floor);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta !== 0) return delta < 0;
  }
  return false;
}

/** Extracts the daemon version from a `session_start` orientation briefing (full or lean), or "". */
export function daemonVersionFromBriefing(briefing: string): string {
  return /Gortex (?:daemon )?[^(\n]*\(v(\d[^,\s)]*)/.exec(briefing)?.[1] ?? "";
}

// ---------------------------------------------------------------------------
// Tool-call normalization (OMP vocabulary -> canonical Claude-Code vocabulary)
// ---------------------------------------------------------------------------

export const toolNameMap: Record<string, string> = {
  read: "Read",
  write: "Write",
  edit: "Edit",
  bash: "Bash",
  shell: "Bash",
  powershell: "Bash",
  grep: "Grep",
  glob: "Glob",
  find: "Glob",
  ls: "Glob",
  task: "Task",
  subagent: "Task",
};

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v !== "") return v;
  }
  return undefined;
}

export function normalizeToolCall(
  ompName: string,
  ompInput: Record<string, unknown>,
): { tool_name: string; tool_input: Record<string, unknown> } {
  const canonical = toolNameMap[ompName.toLowerCase()] ?? ompName;
  const out: Record<string, unknown> = { ...ompInput };

  switch (canonical) {
    case "Read":
    case "Write":
    case "Edit": {
      const filePath = firstString(ompInput, ["file_path", "path", "file", "filepath", "filePath", "absolute_path"]);
      if (filePath !== undefined) out.file_path = filePath;
      break;
    }
    case "Grep":
    case "Glob": {
      const searchPath = firstString(ompInput, [
        "path",
        "file_path",
        "filePath",
        "file",
        "filepath",
        "absolute_path",
        "dir",
        "directory",
      ]);
      if (searchPath !== undefined) out.path = searchPath;

      let pattern = firstString(ompInput, ["pattern", "glob", "query", "regex", "search", "name"]);
      if (pattern === undefined && canonical === "Glob") pattern = searchPath;
      if (pattern !== undefined) out.pattern = pattern;
      break;
    }
    case "Bash": {
      const command = firstString(ompInput, ["command", "cmd", "script"]);
      if (command !== undefined) out.command = command;
      break;
    }
  }

  return { tool_name: canonical, tool_input: out };
}
