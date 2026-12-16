import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import gortexExtension from "../src/index.ts";
import type { BridgeEnvelope, GortexConfig, ProcessDeps } from "../src/index.ts";

interface HarnessOptions {
  tools?: Partial<ToolInfo>[];
  activeTools?: string[];
  toolCommands?: boolean;
  statusPollMs?: number;
  config?: GortexConfig;
  sessionId?: string;
  agentKind?: "main" | "sub";
  agentName?: string;
  cwd?: string;
  resolve?: import("../src/config.ts").ResolveConfigOptions;
  binaryResolves?: (bin: string) => boolean;
  branchEntries?: unknown[];
  onHook?: (env: BridgeEnvelope, signal?: AbortSignal) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

function createHarness(opts: HarnessOptions = {}) {
  const handlers = new Map<string, Array<(ev: any, ctx: any) => any>>();
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const calls: Array<{ envelope: BridgeEnvelope; signal?: AbortSignal }> = [];
  const notices: Array<{ message: string; level?: string }> = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  let tools: ToolInfo[] = (opts.tools ?? [{ name: "mcp__gortex__read", mcpServerName: "gortex", mcpToolName: "read" }]) as ToolInfo[];
  const branchEntries = opts.branchEntries ?? [];

  const deps: ProcessDeps = {
    async execFile(_cmd, _args, execOpts) {
      const envelope = JSON.parse(execOpts?.input ?? "{}") as BridgeEnvelope;
      calls.push({ envelope, signal: execOpts?.signal });
      const reply = opts.onHook ? await opts.onHook(envelope, execOpts?.signal) : {};
      return JSON.stringify(reply);
    },
  };

  const api = {
    pi: { settings: Settings.isolated({ "tools.commands": opts.toolCommands ?? true }) },
    setLabel() {},
    getAllTools: () => tools,
    getActiveTools: () => opts.activeTools ?? tools.map((tool) => tool.name),
    on(event: string, fn: (ev: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, def.handler);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: opts.cwd ?? "/work/repo",
    hasUI: true,
    agent: {
      kind: opts.agentKind ?? "main",
      id: opts.agentKind === "sub" ? "0-Explore" : "Main",
      name: opts.agentName ?? (opts.agentKind === "sub" ? "explore" : "main"),
    },
    ui: {
      notify(message: string, level?: string) {
        notices.push({ message, level });
      },
      setStatus(key: string, text: string | undefined) {
        statuses.push({ key, text });
      },
    },
    sessionManager: {
      getSessionId: () => opts.sessionId ?? "sess-42",
      getBranch: () => branchEntries,
    },
  } as unknown as ExtensionContext;

  const config: GortexConfig = opts.config ?? {
    bin: "gortex",
    mode: "deny",
    hookArgv: ["gortex", "hook", "--agent=oh-my-pi"],
    enforce: true,
  };

  gortexExtension(api, {
    config: opts.resolve ? undefined : config,
    resolve: opts.resolve,
    deps,
    readyWaitMs: 50,
    toolsReadyWaitMs: 60,
    toolsPollMs: 5,
    statusPollMs: opts.statusPollMs ?? 0,
    binaryResolves: opts.binaryResolves ?? (() => true),
  });

  return {
    handlers,
    commands,
    calls,
    notices,
    statuses,
    branchEntries,
    ctx,
    setTools(next: Partial<ToolInfo>[]) {
      tools = next as ToolInfo[];
    },
  };
}

describe("gortexExtension lifecycle (Pi-aligned)", () => {
  test("delivers orientation once, re-injects after session_compact, and forwards session_id on prompt", async () => {
    const h = createHarness({
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Gortex daemon ready (v0.65.0)" };
        if (env.event === "prompt") return { additional_context: "SYMBOL_HINT" };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);

    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "find auth" }, h.ctx);
    expect(turn1.message.customType).toBe("gortex");
    expect(turn1.message.display).toBe(false);
    expect(turn1.message.details).toEqual({ briefing: true });
    expect(turn1.message.content).toContain("Gortex daemon ready (v0.65.0)");
    expect(turn1.message.content).toContain("SYMBOL_HINT");

    // Second turn sends only prompt hints, not duplicate orientation.
    const turn2 = await h.handlers.get("before_agent_start")![0]({ prompt: "next question" }, h.ctx);
    expect(turn2.message.details).toEqual({ briefing: false });
    expect(turn2.message.content).toBe("SYMBOL_HINT");

    // After session_compact, orientation is re-injected once.
    await h.handlers.get("session_compact")![0]({}, h.ctx);
    const turn3 = await h.handlers.get("before_agent_start")![0]({ prompt: "after compact" }, h.ctx);
    expect(turn3.message.details).toEqual({ briefing: true });
    expect(turn3.message.content).toContain("Gortex daemon ready (v0.65.0)");
    expect(turn3.message.content).toContain("SYMBOL_HINT");

    // Every hook call carried session_id.
    expect(h.calls.every((c) => c.envelope.session_id === "sess-42")).toBe(true);
  });

  test("tool_call blocks, returns native additionalContext, and identifies Gortex MCP tools via ToolInfo", async () => {
    const h = createHarness({
      tools: [
        { name: "mcp__gortex_edit", mcpServerName: "gortex", mcpToolName: "edit" },
      ],
      onHook(env) {
        if (env.event === "tool_call" && env.tool_name === "Read" && env.tool_input?.file_path === "blocked.go") {
          return { block: true, reason: "use graph read" };
        }
        if (env.event === "tool_call" && env.tool_name === "Read") {
          return { additional_context: "soft tip" };
        }
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);

    const blocked = await h.handlers.get("tool_call")![0](
      { toolName: "read", toolCallId: "c1", input: { path: "blocked.go" } },
      h.ctx,
    );
    expect(blocked).toEqual({ block: true, reason: "use graph read" });

    const soft = await h.handlers.get("tool_call")![0](
      { toolName: "read", toolCallId: "c2", input: { path: "ok.go" } },
      h.ctx,
    );
    expect(soft).toEqual({ additionalContext: "soft tip" });

    // Gortex MCP tool keeps bare daemon name and sets is_gortex_tool: true.
    await h.handlers.get("tool_call")![0](
      { toolName: "mcp__gortex_edit", toolCallId: "c3", input: { file: "a.go" } },
      h.ctx,
    );
    const gortexCall = h.calls.find((c) => c.envelope.is_gortex_tool === true);
    expect(gortexCall?.envelope.tool_name).toBe("edit");
    expect(gortexCall?.envelope.session_id).toBe("sess-42");
  });

  test("fails open on tool_call and session_stop when no Gortex MCP tools are loaded", async () => {
    const h = createHarness({
      tools: [{ name: "read" }],
      onHook() {
        return { block: true, reason: "should not run" };
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const res = await h.handlers.get("tool_call")![0](
      { toolName: "read", toolCallId: "c1", input: { path: "a.go" } },
      h.ctx,
    );
    expect(res).toBeUndefined();
    expect(h.calls.length).toBe(0);
  });

  test("session_stop uses native OMP stop event, forwards stop_hook_active and AbortSignal", async () => {
    const h = createHarness({
      onHook(env) {
        if (env.event === "stop" && !env.stop_hook_active) {
          return { block: true, reason: "run tests first" };
        }
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const ac = new AbortController();
    const res = await h.handlers.get("session_stop")![0](
      {
        type: "session_stop",
        messages: [],
        last_assistant_message: { role: "assistant", content: [{ type: "text", text: "all done" }] },
        stop_hook_active: false,
        session_id: "sess-stop-1",
        signal: ac.signal,
      },
      h.ctx,
    );

    expect(res).toEqual({ decision: "block", reason: "run tests first" });
    expect(h.calls[0]?.envelope.last_assistant_message).toBe("all done");
    expect(h.calls[0]?.envelope.session_id).toBe("sess-stop-1");
    expect(h.calls[0]?.signal).toBe(ac.signal);
  });

  test("session_stop blocks only when decision.block is true, and session_clear resets orientation state", async () => {
    let startCount = 0;
    const h = createHarness({
      onHook(env) {
        if (env.event === "session_start") {
          startCount += 1;
          return { orientation: `Orientation #${startCount}` };
        }
        if (env.event === "stop") {
          return { block: false, additional_context: "advisory post-task note" };
        }
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn1.message.content).toBe("Orientation #1");

    // Advisory non-blocking additional_context on stop must not force a continuation turn.
    const stopRes = await h.handlers.get("session_stop")![0](
      { type: "session_stop", messages: [], stop_hook_active: false, session_id: "s1", signal: new AbortController().signal },
      h.ctx,
    );
    expect(stopRes).toBeUndefined();

    // After session_clear, next turn fetches a fresh orientation.
    await h.handlers.get("session_clear")![0]({}, h.ctx);
    const turn2 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn2.message.content).toBe("Orientation #2");
  });

  test("input hook runs pre-expansion without duplicating prompt calls, and waitForGortexTools catches late MCP connection", async () => {
    const h = createHarness({
      tools: [],
      onHook(env) {
        if (env.event === "prompt") return { additional_context: `HINT:${env.prompt}` };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    expect(h.statuses.at(-1)).toEqual({ key: "gortex", text: "gortex: no mcp" });

    // Simulate user typing raw input before OMP expands a skill, while MCP connects 15ms later.
    h.handlers.get("input")![0]({ type: "input", text: "raw user text", source: "interactive" }, h.ctx);
    setTimeout(() => {
      h.setTools([{ name: "mcp__gortex_read", mcpServerName: "gortex", mcpToolName: "read" }]);
    }, 15);

    const turn1 = await h.handlers.get("before_agent_start")![0](
      { prompt: "expanded skill body that must not be probed" },
      h.ctx,
    );
    expect(turn1.message.content).toBe("HINT:raw user text");
    expect(h.calls.filter((c) => c.envelope.event === "prompt")).toHaveLength(1);
    expect(h.statuses.at(-1)).toEqual({ key: "gortex", text: "gortex: deny (1 tool)" });

    // Slash commands on `input` must not spawn a prompt hook or fall through to probe expanded skill text.
    h.handlers.get("input")![0]({ type: "input", text: "/skill:review", source: "interactive" }, h.ctx);
    const slashTurn = await h.handlers.get("before_agent_start")![0](
      { reason: "prompt", prompt: "expanded slash skill instructions" },
      h.ctx,
    );
    expect(slashTurn).toBeUndefined();
    expect(h.calls.filter((c) => c.envelope.event === "prompt")).toHaveLength(1);
  });

  test("before_agent_start ignores revive turns without latching startupHookRan", async () => {
    const h = createHarness({
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Fresh orientation" };
        return {};
      },
    });
    await h.handlers.get("session_start")![0]({}, h.ctx);
    const reviveOut = await h.handlers.get("before_agent_start")![0]({ reason: "revive", prompt: "" }, h.ctx);
    expect(reviveOut).toBeUndefined();
    expect(h.calls).toHaveLength(0);

    const realTurn = await h.handlers.get("before_agent_start")![0]({ reason: "prompt", prompt: "" }, h.ctx);
    expect(realTurn.message.content).toBe("Fresh orientation");
  });

  test("skips enforcement when the model has no active graph tools", async () => {
    const h = createHarness({
      activeTools: ["read"],
      onHook: () => ({ block: true, reason: "Prefer graph" }),
    });
    await h.handlers.get("session_start")![0]({}, h.ctx);
    expect(await h.handlers.get("tool_call")![0]({ toolName: "read", input: { path: "main.go" } }, h.ctx)).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  test("footer probes daemon readiness and refreshes on Gortex tool list changes", async () => {
    let state = "indexing";
    const h = createHarness({
      statusPollMs: 60_000,
      onHook: () => ({ daemon_state: state }),
    });
    const notify = h.handlers.get("mcp_notification")![0]!;
    await h.handlers.get("session_start")![0]({}, h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.statuses.at(-1)?.text).toBe("gortex: deny (1 tool) · indexing");
    expect(h.calls[0]?.envelope.event).toBe("status");

    const count = h.statuses.length;
    await notify({ server: "other", method: "notifications/tools/list_changed" }, h.ctx);
    expect(h.statuses).toHaveLength(count);

    state = "ready";
    await notify({ server: "gortex", method: "notifications/tools/list_changed" }, h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.statuses.at(-1)?.text).toBe("gortex: deny (1 tool)");

    h.setTools([]);
    await notify({ server: "gortex", method: "notifications/tools/list_changed" }, h.ctx);
    expect(h.statuses.at(-1)?.text).toBe("gortex: no mcp");
    await h.handlers.get("session_shutdown")![0]({}, h.ctx);
    expect(h.statuses.at(-1)).toEqual({ key: "gortex", text: undefined });
  });

  test("an in-flight footer probe cannot update the next session", async () => {
    let finish!: (decision: Record<string, unknown>) => void;
    let started!: () => void;
    const probing = new Promise<void>((resolve) => { started = resolve; });
    const h = createHarness({
      statusPollMs: 60_000,
      onHook: () => new Promise((resolve) => { finish = resolve; started(); }),
    });
    const keepAlive = setTimeout(() => {}, 1_000);
    try {
      await h.handlers.get("session_start")![0]({}, h.ctx);
      await probing;
      h.setTools([]);
      await h.handlers.get("session_switch")![0]({}, h.ctx);
      expect(h.calls[0]?.signal?.aborted).toBe(true);
      finish({ daemon_state: "unreachable" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.statuses.at(-1)?.text).toBe("gortex: no mcp");
    } finally {
      clearTimeout(keepAlive);
      await h.handlers.get("session_shutdown")![0]({}, h.ctx);
    }
  });

  test("explicit foreign MCP metadata takes precedence over a Gortex-looking tool name", async () => {
    const foreign = { name: "mcp__gortex_shadow_read", mcpServerName: "gortex-shadow", mcpToolName: "read" };
    const h = createHarness({ tools: [foreign], agentKind: "sub", agentName: "gortex-search" });
    await h.handlers.get("session_start")![0]({}, h.ctx);
    const result = await h.handlers.get("tool_call")![0]({ toolName: foreign.name, input: {} }, h.ctx);
    expect(result?.block).toBe(true);
    expect(h.calls).toHaveLength(0);
  });

  test("missing gortex binary reports status, informs turn 1, and skips hook calls", async () => {
    const h = createHarness({
      tools: [],
      binaryResolves: () => false,
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    expect(h.statuses.at(-1)).toEqual({ key: "gortex", text: "gortex: binary not found" });

    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "hello" }, h.ctx);
    expect(turn1.message.content).toContain("was not found");
    expect(h.calls).toHaveLength(0);
  });

  test("subagent sessions skip UI status/notify and session_stop while still enforcing tool_call", async () => {
    const h = createHarness({
      agentKind: "sub",
      onHook(env) {
        if (env.event === "tool_call") return { block: true, reason: "use graph read" };
        if (env.event === "stop") return { block: true, reason: "should not run on subagent" };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    expect(h.statuses).toHaveLength(0);

    const blocked = await h.handlers.get("tool_call")![0](
      { toolName: "read", toolCallId: "s1", input: { path: "a.go" } },
      h.ctx,
    );
    expect(blocked).toEqual({ block: true, reason: "use graph read" });

    const stopRes = await h.handlers.get("session_stop")![0](
      { type: "session_stop", messages: [], stop_hook_active: false, session_id: "sub-1", signal: new AbortController().signal },
      h.ctx,
    );
    expect(stopRes).toBeUndefined();
    expect(h.notices).toHaveLength(0);
  });

  test("warns on daemon version skew and /gortex reports read-only status", async () => {
    const h = createHarness({
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Gortex daemon ready (v0.50.0)" };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn1.message.content).toContain("older than the 0.64.13");
    expect(h.notices.some((n) => n.level === "warning" && n.message.includes("gortex upgrade"))).toBe(true);

    await h.commands.get("gortex")!("", h.ctx);
    expect(h.notices.some((n) => n.level === "info" && n.message.includes("Hook posture: deny"))).toBe(true);
  });

  test("re-injects orientation after compaction and /clear even when old briefing remains in full branch journal", async () => {
    let startCount = 0;
    const h = createHarness({
      onHook(env) {
        if (env.event === "session_start") {
          startCount += 1;
          return { orientation: `Orientation #${startCount}` };
        }
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn1.message.content).toBe("Orientation #1");

    // Simulate OMP's full journal keeping turn-1 briefing before a compaction boundary.
    h.branchEntries.push(
      { id: "e1", type: "custom_message", customType: "gortex", details: { briefing: true } },
      { id: "e2", type: "message" },
      { id: "c1", type: "compaction", firstKeptEntryId: "e2" },
    );
    await h.handlers.get("session_compact")![0]({}, h.ctx);
    const afterCompact = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(afterCompact.message.content).toBe("Orientation #1");

    // If compaction kept the briefing entry (firstKeptEntryId === "e1"), do not duplicate it.
    h.branchEntries.push({ id: "c2", type: "compaction", firstKeptEntryId: "e1" });
    await h.handlers.get("session_compact")![0]({}, h.ctx);
    const keptBriefing = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(keptBriefing).toBeUndefined();

    // After /clear, OMP appends a reset_boundary; orientation must be re-injected.
    h.branchEntries.push({ id: "r1", type: "reset_boundary" });
    await h.handlers.get("session_clear")![0]({}, h.ctx);
    const afterClear = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(afterClear.message.content).toBe("Orientation #2");
  });

  test("does not inject session_start orientation when 0 Gortex MCP tools loaded", async () => {
    const h = createHarness({
      tools: [],
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Should not inject without MCP" };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn1).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  test("non-turn slash command followed by extension input does not poison next turn prompt hints", async () => {
    const h = createHarness({
      onHook(env) {
        if (env.event === "prompt") return { additional_context: `HINT:${env.prompt}` };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);

    // User runs /gortex (no agent turn), then an extension sends a message.
    h.handlers.get("input")![0]({ type: "input", text: "/gortex", source: "interactive" }, h.ctx);
    await h.commands.get("gortex")!("", h.ctx);
    h.handlers.get("input")![0]({ type: "input", text: "from extension", source: "extension" }, h.ctx);
    const extTurn = await h.handlers.get("before_agent_start")![0]({ prompt: "from extension" }, h.ctx);
    expect(extTurn.message.content).toBe("HINT:from extension");
  });

  test("gortex-search and gortex-impact subagents enforce hard read-only allowlist even when enforce=false", async () => {
    const h = createHarness({
      agentKind: "sub",
      agentName: "gortex-search",
      config: { bin: "gortex", mode: "deny", hookArgv: ["gortex", "hook", "--agent=oh-my-pi"], enforce: false },
      tools: [
        { name: "mcp__gortex_explore", mcpServerName: "gortex", mcpToolName: "explore" },
        { name: "mcp__gortex_edit", mcpServerName: "gortex", mcpToolName: "edit" },
        { name: "mcp__github_create_issue", mcpServerName: "github", mcpToolName: "create_issue" },
      ],
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);

    const allowed = await h.handlers.get("tool_call")![0](
      { toolName: "mcp__gortex_explore", toolCallId: "t1", input: {} },
      h.ctx,
    );
    expect(allowed).toBeUndefined();

    // OMP's built-in read-only `yield` completion tool must never be blocked.
    const yieldAllowed = await h.handlers.get("tool_call")![0](
      { toolName: "yield", toolCallId: "t1b", input: { data: { verdict: "safe" } } },
      h.ctx,
    );
    expect(yieldAllowed).toBeUndefined();

    const blockedMutate = await h.handlers.get("tool_call")![0](
      { toolName: "mcp__gortex_edit", toolCallId: "t2", input: {} },
      h.ctx,
    );
    expect(blockedMutate?.block).toBe(true);
    expect(blockedMutate?.reason).toContain("read-only");

    const blockedOtherMcp = await h.handlers.get("tool_call")![0](
      { toolName: "mcp__github_create_issue", toolCallId: "t3", input: {} },
      h.ctx,
    );
    expect(blockedOtherMcp?.block).toBe(true);
    expect(h.calls).toHaveLength(0);
  });

  test("late MCP connection after the turn-1 wait still delivers orientation on a later turn", async () => {
    const h = createHarness({
      tools: [],
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Gortex daemon ready (v0.65.0)" };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    // Turn 1: MCP never connects within the wait window.
    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn1).toBeUndefined();
    expect(h.calls).toHaveLength(0);

    // MCP connects after the wait expired; the next turn must brief exactly once.
    h.setTools([{ name: "mcp__gortex_read", mcpServerName: "gortex", mcpToolName: "read" }]);
    const turn2 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn2.message.details).toEqual({ briefing: true });
    expect(turn2.message.content).toContain("Gortex daemon ready (v0.65.0)");
    expect(h.calls.filter((c) => c.envelope.event === "session_start")).toHaveLength(1);

    const turn3 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn3).toBeUndefined();
    expect(h.calls.filter((c) => c.envelope.event === "session_start")).toHaveLength(1);
  });

  test("subagent with 0 Gortex MCP tools skips session_start orientation", async () => {
    const h = createHarness({
      agentKind: "sub",
      tools: [{ name: "read" }],
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Should not inject" };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "scan" }, h.ctx);
    expect(turn1).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  test("session_branch and session_tree re-inject orientation after rewind, and /compact clears stale slash pendingHints", async () => {
    const h = createHarness({
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Gortex daemon ready (v0.65.0)" };
        if (env.event === "prompt") return { additional_context: `HINT:${env.prompt}` };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);

    // /compact sets pendingHints to Promise.resolve("") on input; session_compact must clear it.
    h.handlers.get("input")![0]({ type: "input", text: "/compact", source: "interactive" }, h.ctx);
    await h.handlers.get("session_compact")![0]({}, h.ctx);
    const afterCompact = await h.handlers.get("before_agent_start")![0]({ prompt: "auto continue" }, h.ctx);
    expect(afterCompact.message.content).toContain("Gortex daemon ready (v0.65.0)");
    expect(afterCompact.message.content).toContain("HINT:auto continue");

    // Rewinding via session_tree / session_branch re-injects orientation when missing from branch.
    await h.handlers.get("session_tree")![0]({}, h.ctx);
    const afterTree = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(afterTree.message.content).toBe("Gortex daemon ready (v0.65.0)");
  });

  test("/gortex reports ancestor project sidecar path when invoked from a subdirectory", async () => {
    const files = new Map<string, string>([
      ["/work/repo/.omp/gortex.json", JSON.stringify({ hook_mode: "enrich" })],
    ]);
    const h = createHarness({
      cwd: "/work/repo/packages/web",
      resolve: {
        home: "/fake/home",
        agentDir: "/fake/home/.omp/agent",
        pluginsDir: "/fake/home/.omp/plugins",
        env: {},
        readFile: (p) => {
          const v = files.get(p);
          if (v === undefined) throw new Error("ENOENT");
          return v;
        },
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    await h.commands.get("gortex")!("", h.ctx);
    expect(h.notices.some((n) => n.message.includes("Project sidecar: /work/repo/.omp/gortex.json"))).toBe(true);
    expect(h.notices.some((n) => n.message.includes("Hook posture: enrich"))).toBe(true);
  });

  test("resolves daemon examples against active Gortex names each time the briefing is delivered", async () => {
    const h = createHarness({
      tools: [
        { name: "mcp__gortex_shadow_explore", mcpServerName: "gortex-shadow", mcpToolName: "explore" },
        { name: "old_explore", mcpServerName: "gortex", mcpToolName: "explore" },
        { name: "mcp__gortex_explore", mcpServerName: "gortex", mcpToolName: "explore" },
        { name: "mcp__gortex_read" },
      ],
      activeTools: ["mcp__gortex_shadow_explore", "mcp__gortex_explore", "mcp__gortex_read", "graph_probe"],
      onHook(env) {
        if (env.event === "session_start") {
          return {
            orientation: 'Call `mcp__gortex__explore` (never a bare `explore`), then `read(operation:"file", target:{file:"read.ts"})`.',
          };
        }
        if (env.event === "tool_call") return { additional_context: 'Try `mcp__gortex__explore(operation:"task")`.' };
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const turn = await h.handlers.get("before_agent_start")![0]({}, h.ctx);
    expect(turn.message.content).toBe(
      'Call `mcp__gortex_explore` (never a bare `explore`), then `mcp__gortex_read(operation:"file", target:{file:"read.ts"})`.',
    );

    h.setTools([{ name: "graph_probe", mcpServerName: "gortex", mcpToolName: "explore" }]);
    await h.handlers.get("session_compact")![0]({}, h.ctx);
    const compacted = await h.handlers.get("before_agent_start")![0]({}, h.ctx);
    expect(compacted.message.content).toBe(
      'Call `graph_probe` (never a bare `explore`), then `read(operation:"file", target:{file:"read.ts"})`.',
    );
    const advice = await h.handlers.get("tool_call")![0]({ toolName: "read", input: { path: "a.go" } }, h.ctx);
    expect(advice.additionalContext).toBe('Try `graph_probe(operation:"task")`.');
  });

  test("adds OMP shell-CLI flag guidance to briefing, hook denials, and bash unknown-flag errors when bash is active", async () => {
    const readToolWithSchema: Partial<ToolInfo> = {
      name: "mcp__gortex_read",
      mcpServerName: "gortex",
      mcpToolName: "read",
      parameters: {
        type: "object",
        properties: {
          operation: { type: "string", enum: ["editing_context", "file", "source"] },
          target: {
            type: "object",
            additionalProperties: false,
            properties: {
              file: { type: "string" },
              symbol: { type: "string" },
            },
          },
          options: {
            type: "object",
            additionalProperties: true,
            properties: {
              new_user_task: { type: "boolean" },
            },
          },
          output: { type: "object", properties: {}, additionalProperties: true },
        },
      } as unknown as ToolInfo["parameters"],
    };
    const foreignShadow: Partial<ToolInfo> = {
      name: "mcp__gortex_shadow_read",
      mcpServerName: "gortex-shadow",
      mcpToolName: "read",
      parameters: readToolWithSchema.parameters,
    };

    const h = createHarness({
      tools: [{ name: "bash" }, readToolWithSchema, foreignShadow],
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Gortex daemon ready (v0.65.0)" };
        if (env.event === "tool_call" && env.tool_name === "Read") {
          return {
            block: true,
            reason: 'Use `read(operation:"editing_context", target:{file:"a.go"})` instead.',
          };
        }
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);

    // Session briefing includes schema-derived OMP shell-CLI guidance and keeps it after compaction.
    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn1.message.content).toContain("Gortex daemon ready (v0.65.0)");
    expect(turn1.message.content).toContain("[Gortex OMP shell CLI]");
    expect(turn1.message.content).toContain("`--target.file`");
    expect(turn1.message.content).toContain("`--options.new-user-task`");
    expect(turn1.message.content).toContain("`--output '{...}'`");

    await h.handlers.get("session_compact")![0]({}, h.ctx);
    const afterCompact = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(afterCompact.message.content).toContain("[Gortex OMP shell CLI]");

    // Go hook deny citing `target:{file:...}` gets a one-line OMP shell-CLI reminder.
    const blocked = await h.handlers.get("tool_call")![0](
      { toolName: "read", toolCallId: "c1", input: { path: "a.go" } },
      h.ctx,
    );
    expect(blocked.block).toBe(true);
    expect(blocked.reason).toContain('`mcp__gortex_read(operation:"editing_context", target:{file:"a.go"})`');
    expect(blocked.reason).toContain("OMP shell CLI: use dotted flags (e.g. `--target.file <value>`)");

    // Failing bash invocation of `mcp__gortex_read --target ...` returns exact flag recovery via additionalContext.
    const bashErr = await h.handlers.get("tool_result")![0](
      {
        type: "tool_result",
        toolCallId: "b1",
        toolName: "bash",
        input: { command: `mcp__gortex_read --operation editing_context --target '{"file":"a.go"}'` },
        isError: true,
        content: [{ type: "text", text: "mcp__gortex_read: unknown flag `--target`\nmcp__gortex_read: run `mcp__gortex_read --help`\n" }],
        details: undefined,
      },
      h.ctx,
    );
    expect(bashErr?.additionalContext).toContain("`mcp__gortex_read` has no `--target` flag");
    expect(bashErr?.additionalContext).toContain("`--target.file`");

    // Non-error bash result and foreign MCP tool errors receive no hint.
    const bashOk = await h.handlers.get("tool_result")![0](
      {
        type: "tool_result",
        toolCallId: "b2",
        toolName: "bash",
        input: { command: "echo ok" },
        isError: false,
        content: [{ type: "text", text: "mcp__gortex_read: unknown flag `--target`\n" }],
        details: undefined,
      },
      h.ctx,
    );
    expect(bashOk).toBeUndefined();

    const foreignErr = await h.handlers.get("tool_result")![0](
      {
        type: "tool_result",
        toolCallId: "b3",
        toolName: "bash",
        input: { command: "mcp__gortex_shadow_read --target '{}'" },
        isError: true,
        content: [{ type: "text", text: "mcp__gortex_shadow_read: unknown flag `--target`\n" }],
        details: undefined,
      },
      h.ctx,
    );
    expect(foreignErr).toBeUndefined();
  });

  test.each([
    { bash: false, commands: true },
    { bash: true, commands: false },
  ])("omits shell guidance for top-level tools (bash=$bash, commands=$commands)", async ({ bash, commands }) => {
    const readToolWithSchema: Partial<ToolInfo> = {
      name: "mcp__gortex_read",
      mcpServerName: "gortex",
      mcpToolName: "read",
      parameters: {
        type: "object",
        properties: {
          target: { type: "object", properties: { file: { type: "string" } } },
        },
      } as unknown as ToolInfo["parameters"],
    };

    const h = createHarness({
      tools: bash ? [{ name: "bash" }, readToolWithSchema] : [readToolWithSchema],
      toolCommands: commands,
      onHook(env) {
        if (env.event === "session_start") return { orientation: "Gortex daemon ready (v0.65.0)" };
        if (env.event === "tool_call") {
          return { block: true, reason: 'Use `read(target:{file:"a.go"})`.' };
        }
        return {};
      },
    });

    await h.handlers.get("session_start")![0]({}, h.ctx);
    const turn1 = await h.handlers.get("before_agent_start")![0]({ prompt: "" }, h.ctx);
    expect(turn1.message.content).toBe("Gortex daemon ready (v0.65.0)");

    const blocked = await h.handlers.get("tool_call")![0](
      { toolName: "read", toolCallId: "c1", input: { path: "a.go" } },
      h.ctx,
    );
    expect(blocked).toEqual({ block: true, reason: 'Use `mcp__gortex_read(target:{file:"a.go"})`.' });
    if (bash) {
      const result = await h.handlers.get("tool_result")![0](
        { toolName: "bash", isError: true, content: "mcp__gortex_read: unknown flag `--target`" },
        h.ctx,
      );
      expect(result).toBeUndefined();
    }
  });
});
