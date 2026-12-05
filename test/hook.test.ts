import { describe, expect, test } from "bun:test";
import {
  MIN_GORTEX_VERSION,
  bareToolName,
  callHook,
  daemonVersionFromBriefing,
  isBelowVersion,
  isGortexToolName,
  normalizeToolCall,
} from "../src/hook.ts";
import type { ProcessDeps } from "../src/runtime.ts";

describe("hook bridge helpers", () => {
  test("callHook sends JSON envelope and parses BridgeDecision", async () => {
    let capturedCmd = "";
    let capturedArgs: string[] = [];
    let capturedInput = "";
    const deps: ProcessDeps = {
      async execFile(cmd, args, opts) {
        capturedCmd = cmd;
        capturedArgs = args;
        capturedInput = opts?.input ?? "";
        return JSON.stringify({ block: true, reason: "use graph" });
      },
    };

    const res = await callHook(["/bin/gortex", "hook", "--agent=oh-my-pi"], deps, {
      event: "tool_call",
      tool_name: "Read",
      cwd: "/repo",
      session_id: "sess-1",
    });

    expect(capturedCmd).toBe("/bin/gortex");
    expect(capturedArgs).toEqual(["hook", "--agent=oh-my-pi"]);
    expect(JSON.parse(capturedInput)).toEqual({
      event: "tool_call",
      tool_name: "Read",
      cwd: "/repo",
      session_id: "sess-1",
    });
    expect(res).toEqual({ block: true, reason: "use graph" });
  });

  test("callHook fails open on process error, empty stdout, or non-object JSON", async () => {
    const failing: ProcessDeps = {
      async execFile() {
        throw new Error("boom");
      },
    };
    const arrayReply: ProcessDeps = {
      async execFile() {
        return "[1, 2, 3]";
      },
    };
    const emptyReply: ProcessDeps = {
      async execFile() {
        return "   \n";
      },
    };

    expect(await callHook(["gortex", "hook"], failing, { event: "session_start" })).toEqual({});
    expect(await callHook(["gortex", "hook"], arrayReply, { event: "session_start" })).toEqual({});
    expect(await callHook(["gortex", "hook"], emptyReply, { event: "session_start" })).toEqual({});
  });

  test("normalizeToolCall maps OMP built-ins and aliases to canonical vocabulary without cross-tool key leakage", () => {
    expect(normalizeToolCall("read", { path: "a.go", name: "unused" })).toEqual({
      tool_name: "Read",
      tool_input: { path: "a.go", name: "unused", file_path: "a.go" },
    });
    expect(normalizeToolCall("shell", { cmd: "go test ./...", path: "/tmp" })).toEqual({
      tool_name: "Bash",
      tool_input: { cmd: "go test ./...", path: "/tmp", command: "go test ./..." },
    });
    expect(normalizeToolCall("find", { filePath: "internal/" })).toEqual({
      tool_name: "Glob",
      tool_input: { filePath: "internal/", path: "internal/", pattern: "internal/" },
    });
    expect(normalizeToolCall("grep", { search: "foo", file_path: "pkg/" })).toEqual({
      tool_name: "Grep",
      tool_input: { search: "foo", file_path: "pkg/", path: "pkg/", pattern: "foo" },
    });
    expect(normalizeToolCall("subagent", { prompt: "check" })).toEqual({
      tool_name: "Task",
      tool_input: { prompt: "check" },
    });
  });

  test("Gortex MCP tool prefix detection and version checks (full + lean briefings)", () => {
    expect(isGortexToolName("mcp__gortex__read")).toBe(true);
    expect(isGortexToolName("mcp__gortex_read")).toBe(true);
    expect(isGortexToolName("mcp_gortex_edit")).toBe(true);
    expect(isGortexToolName("mcp__gortex_")).toBe(false);
    expect(isGortexToolName("read")).toBe(false);
    expect(bareToolName("mcp__gortex__read")).toBe("read");
    expect(bareToolName("mcp__gortex_read")).toBe("read");
    expect(bareToolName("mcp_gortex_edit")).toBe("edit");

    expect(isBelowVersion("0.64.12", MIN_GORTEX_VERSION)).toBe(true);
    expect(isBelowVersion("0.64.13", MIN_GORTEX_VERSION)).toBe(false);
    expect(isBelowVersion("v0.65.0+2b5480bf", MIN_GORTEX_VERSION)).toBe(false);
    expect(daemonVersionFromBriefing("Gortex daemon ready (v0.65.1, 31k nodes)")).toBe("0.65.1");
    expect(daemonVersionFromBriefing("✓ Gortex ready (v0.64.11): 1 repo(s), 1103 nodes.")).toBe("0.64.11");
    expect(daemonVersionFromBriefing("✓ Gortex warming up — enforcement partial (v0.64.11): 1 repo(s).")).toBe("0.64.11");
    expect(daemonVersionFromBriefing("no version here")).toBe("");
  });
});
