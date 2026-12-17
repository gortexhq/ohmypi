// Gortex extension for Oh My Pi (OMP).
//
// OMP supports native MCP (`.omp/mcp.json` and `<agentDir>/mcp.json`), so this
// extension stays focused on what MCP alone cannot do:
// - Session briefings (with post-compaction & session-switch re-injection)
// - Pre-skill-expansion per-prompt symbol hints on `input`
// - Read-discipline enforcement on `tool_call` via native `additionalContext`
// - Native `session_stop` verification with `AbortSignal`
// - Live TUI status updated from the active MCP tool list and a cheap daemon probe
//
// All policy decisions stay in Go (`gortex hook --agent=oh-my-pi`). This
// package never writes source files. Verified batch writes go to omp's change journal.

import type {
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  McpNotificationEvent,
  SessionStopEvent,
  SessionStopEventResult,
  ToolCallEvent,
  ToolCallEventResult,
  ToolInfo,
} from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

import { BatchAttribution } from "./commit-evidence.ts";
import { resolveAgentDir, resolveConfig, resolveSidecarPaths } from "./config.ts";
import type { GortexConfig, ResolveConfigOptions } from "./config.ts";
import {
  MCP_SERVER_NAME,
  MIN_GORTEX_VERSION,
  bareToolName,
  callHook,
  daemonVersionFromBriefing,
  isBelowVersion,
  isGortexToolName,
  normalizeToolCall,
} from "./hook.ts";
import { nodeProcessDeps, resolveExecutable } from "./runtime.ts";
import type { ProcessDeps } from "./runtime.ts";
import { appendShellCliHint, formatShellCliBriefing, formatShellCliErrorHint } from "./tool-cli-hints.ts";

export type { GortexConfig, HookMode, ResolveConfigOptions, SidecarConfig } from "./config.ts";
export type { BridgeDecision, BridgeEnvelope } from "./hook.ts";
export type { ExecFileOpts, ProcessDeps } from "./runtime.ts";

/** How long `before_agent_start` waits for `session_start` to resolve config. */
const READY_WAIT_MS = 15_000;

/** How long the first turn waits for OMP to finish connecting the Gortex MCP server. */
const TOOLS_READY_WAIT_MS = 5_000;
const STATUS_POLL_MS = 15_000;

/** Marks the hidden messages this extension stores in the session. */
const GORTEX_MESSAGE_TYPE = "gortex";

/** Footer status bar key owned by this extension. */
const STATUS_KEY = "gortex";

/**
 * Hard read-only bare-tool allowlists for bundled Gortex subagents.
 * OMP 19+ appends every parent MCP tool via `alwaysInclude` regardless of
 * `agents/*.md` `tools:`, so `tool_call` enforces the declared allowlist here
 * independently of `config.enforce`.
 */
const READ_ONLY_SUBAGENT_TOOLS: Record<string, ReadonlySet<string>> = {
  "gortex-search": new Set([
    "capabilities",
    "explore",
    "search",
    "read",
    "relations",
    "trace",
    "analyze",
    "recall",
    "workspace",
  ]),
  "gortex-impact": new Set([
    "capabilities",
    "explore",
    "search",
    "read",
    "relations",
    "trace",
    "analyze",
    "change",
    "recall",
    "workspace",
  ]),
};

/** OMP built-in read-only subagent completion tools that must never be blocked. */
const SUBAGENT_CONTROL_TOOLS: ReadonlySet<string> = new Set(["yield"]);

interface GortexMessageDetails {
  /** Whether the message includes the session briefing, not only hints/warnings. */
  briefing: boolean;
}

/** Injectable test seams. OMP itself calls the factory with `pi` alone. */
export interface GortexExtensionOptions {
  /** Fixed configuration; `resolveConfig()` runs per session when absent. */
  config?: GortexConfig;
  /** Seams forwarded to `resolveConfig()`. */
  resolve?: ResolveConfigOptions;
  /** Process seam for `gortex hook`. */
  deps?: ProcessDeps;
  /** Readiness barrier timeout override in milliseconds. */
  readyWaitMs?: number;
  /** Override for the first-turn wait on OMP connecting the Gortex MCP server. */
  toolsReadyWaitMs?: number;
  /** Poll interval override for `waitForGortexTools` in milliseconds. */
  toolsPollMs?: number;
  /** Override footer probe cadence. Zero disables periodic probes. */
  statusPollMs?: number;
  /** Override for checking whether `config.bin` resolves to an executable. */
  binaryResolves?: (bin: string) => boolean;
}

function isSubagent(ctx: ExtensionContext | undefined): boolean {
  return ctx?.agent?.kind === "sub";
}

function binaryMissingMessage(bin: string): string {
  return (
    `[Gortex] graph tools are unavailable this session: the gortex binary (\`${bin}\`) was not found. ` +
    `Use OMP's own tools, and tell the user to install Gortex or set GORTEX_BIN, then reload.`
  );
}

function notifyUser(ctx: ExtensionContext | undefined, message: string, level: "info" | "warning" = "warning"): void {
  try {
    if (!isSubagent(ctx) && ctx?.hasUI) ctx.ui.notify(message, level);
  } catch {
    // advisory only
  }
}

function setFooterStatus(ctx: ExtensionContext | undefined, text: string | undefined): void {
  try {
    if (!isSubagent(ctx) && ctx?.hasUI && typeof ctx.ui?.setStatus === "function") {
      ctx.ui.setStatus(STATUS_KEY, text);
    }
  } catch {
    // advisory only
  }
}

function reportVersionSkew(ctx: ExtensionContext | undefined, serverVersion: string): string {
  if (serverVersion === "" || !isBelowVersion(serverVersion, MIN_GORTEX_VERSION)) return "";
  notifyUser(
    ctx,
    `gortex ${serverVersion} is older than ${MIN_GORTEX_VERSION}, which this extension targets. ` +
      `Graph tools and read discipline may be missing or wrong. Run \`gortex upgrade\`.`,
  );
  return (
    `[Gortex] the daemon is gortex ${serverVersion}, older than the ${MIN_GORTEX_VERSION} this ` +
    `extension targets. A graph tool may be missing or behave unexpectedly. If one ` +
    `does, tell the user to run \`gortex upgrade\`.`
  );
}

function gortexMessage(content: string, briefing: boolean): BeforeAgentStartEventResult {
  const details: GortexMessageDetails = { briefing };
  return { message: { customType: GORTEX_MESSAGE_TYPE, content, display: false, details } };
}

function sessionIdOf(ctx: ExtensionContext | undefined): string {
  try {
    return ctx?.sessionManager?.getSessionId?.() ?? "";
  } catch {
    return "";
  }
}

/**
 * Checks whether a Gortex briefing is still present in the live model context
 * window of the current session branch — slicing past the latest `compaction`
 * (honoring `firstKeptEntryId`) and `reset_boundary` (`/clear`) entries,
 * matching OMP 19+'s `buildSessionContext`.
 */
function briefingInContext(ctx: ExtensionContext | undefined): boolean {
  try {
    const entries = (ctx?.sessionManager?.getBranch?.() ?? []) as Array<{
      id?: string;
      type?: string;
      customType?: string;
      firstKeptEntryId?: string;
      details?: GortexMessageDetails;
    }>;
    let resetIdx = -1;
    let compactIdx = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      const t = entries[i]?.type;
      if (resetIdx === -1 && t === "reset_boundary") resetIdx = i;
      if (compactIdx === -1 && t === "compaction") compactIdx = i;
      if (resetIdx !== -1 && compactIdx !== -1) break;
    }
    let startIdx = 0;
    if (resetIdx > compactIdx) {
      startIdx = resetIdx + 1;
    } else if (compactIdx >= 0) {
      const firstKeptId = entries[compactIdx]?.firstKeptEntryId;
      const keptIdx = firstKeptId ? entries.findIndex((e) => e.id === firstKeptId) : -1;
      startIdx = keptIdx >= 0 && keptIdx < compactIdx ? keptIdx : compactIdx + 1;
    }
    for (let i = startIdx; i < entries.length; i++) {
      const e = entries[i];
      if (e?.type === "custom_message" && e.customType === GORTEX_MESSAGE_TYPE && e.details?.briefing === true) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function listAllTools(pi: ExtensionAPI): ToolInfo[] {
  try {
    return typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
  } catch {
    return [];
  }
}

function isGortexToolInfo(tool: ToolInfo): boolean {
  return tool.mcpServerName === undefined ? isGortexToolName(tool.name) : tool.mcpServerName === MCP_SERVER_NAME;
}

function activeGortexTools(pi: ExtensionAPI, active = new Set(pi.getActiveTools())): ToolInfo[] {
  return listAllTools(pi).filter((tool) => active.has(tool.name) && isGortexToolInfo(tool));
}

function daemonToolName(tool: ToolInfo): string {
  return tool.mcpToolName || bareToolName(tool.name);
}

function shellCommandsEnabled(pi: ExtensionAPI): boolean {
  return lookup("tools.commands")?.get(pi.pi.settings) !== false;
}

function formatGuidance(pi: ExtensionAPI, raw: string, kind: "briefing" | "hook"): string {
  const active = new Set(pi.getActiveTools());
  const tools = activeGortexTools(pi, active);
  // Only rewrite qualified MCP names and Gortex call examples. Bare names in
  // prose (notably "never a bare `explore`") can refer to the host instead.
  const message = raw.replace(/`([\w.-]+)(`|\(\s*(?:operation|target)\s*:)/g, (match, name: string, suffix: string) => {
    if (suffix === "`" && !isGortexToolName(name)) return match;
    const bare = bareToolName(name);
    const tool = tools.find((candidate) => daemonToolName(candidate) === bare);
    return tool ? `\`${tool.name}${suffix}` : match;
  });

  if (!active.has("bash") || !shellCommandsEnabled(pi)) return message;
  if (kind === "hook") return appendShellCliHint(message, tools);
  const cliNote = formatShellCliBriefing(tools);
  return cliNote ? `${message}\n\n${cliNote}` : message;
}

/** Count of Gortex MCP tools available to the current model turn. */
export function gortexToolCount(pi: ExtensionAPI): number {
  return activeGortexTools(pi).length;
}

/** True when OMP currently exposes at least one Gortex MCP tool. */
export function gortexToolsReady(pi: ExtensionAPI): boolean {
  return gortexToolCount(pi) > 0;
}

/** Resolves true once Gortex MCP tools are active, or false when `ms` passes first. */
export async function waitForGortexTools(pi: ExtensionAPI, ms: number, pollMs = 100): Promise<boolean> {
  if (gortexToolsReady(pi)) return true;
  if (ms <= 0) return false;
  const deadline = Date.now() + ms;
  while (!gortexToolsReady(pi)) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now())));
      (timer as { unref?: () => void })?.unref?.();
    });
  }
  return true;
}

/**
 * Identifies whether `toolName` is a Gortex MCP tool and resolves its bare
 * daemon tool name, preferring OMP's `ToolInfo.mcpToolName` metadata when present.
 */
function resolveGortexTool(
  pi: ExtensionAPI,
  toolName: string,
): { isGortex: true; bareName: string; tool?: ToolInfo } | { isGortex: false } {
  const match = listAllTools(pi).find((tool) => tool.name === toolName);
  if (match) {
    if (!isGortexToolInfo(match)) return { isGortex: false };
    return { isGortex: true, bareName: daemonToolName(match), tool: match };
  }
  if (isGortexToolName(toolName)) {
    return { isGortex: true, bareName: bareToolName(toolName) };
  }
  return { isGortex: false };
}

function extractMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: string; text?: unknown } => Boolean(part) && typeof part === "object")
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function extractLastAssistantText(event: SessionStopEvent): string {
  if (event.last_assistant_message) {
    return extractMessageText(event.last_assistant_message);
  }
  const messages = Array.isArray(event.messages) ? event.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: string } | undefined;
    if (msg?.role === "assistant") return extractMessageText(msg);
  }
  return "";
}

export default function gortexExtension(pi: ExtensionAPI, options: GortexExtensionOptions = {}): void {
  pi.setLabel?.("Gortex");

  const configFor = (cwd?: string): GortexConfig =>
    options.config ?? resolveConfig({ ...options.resolve, cwd: cwd ?? options.resolve?.cwd });
  let config = configFor();
  const deps = options.deps ?? nodeProcessDeps;
  const attribution = new BatchAttribution();
  const readyWaitMs = options.readyWaitMs ?? READY_WAIT_MS;
  const toolsReadyWaitMs = options.toolsReadyWaitMs ?? TOOLS_READY_WAIT_MS;
  const toolsPollMs = options.toolsPollMs ?? 100;
  const statusPollMs = options.statusPollMs ?? STATUS_POLL_MS;
  const checkBinary =
    options.binaryResolves ?? ((bin: string) => resolveExecutable(bin, options.resolve?.env) !== undefined);

  let startupHookRan = false;
  let toolsSettled = false;
  let binaryFound = true;
  let briefing = "";
  let briefingCompacted = false;
  let statusNote = "";
  let statusCtx: ExtensionContext | undefined;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let statusProbe: AbortController | undefined;
  let pendingHints: Promise<string> | undefined;

  let markStarted!: () => void;
  const sessionStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  function waitForSession(ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      (timer as { unref?: () => void })?.unref?.();
      void sessionStarted.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  function refreshStatus(ctx: ExtensionContext | undefined): void {
    if (!binaryFound) {
      setFooterStatus(ctx, "gortex: binary not found");
      return;
    }
    const count = gortexToolCount(pi);
    const suffix = statusNote ? ` · ${statusNote}` : "";
    if (count === 0) {
      setFooterStatus(ctx, `gortex: no mcp${suffix}`);
      return;
    }
    const posture = config.enforce ? config.mode : "off";
    const unit = count === 1 ? "tool" : "tools";
    setFooterStatus(ctx, `gortex: ${posture} (${count} ${unit})${suffix}`);
  }

  function stopStatusPolling(): void {
    statusCtx = undefined;
    clearTimeout(statusTimer);
    statusTimer = undefined;
    statusProbe?.abort();
    statusProbe = undefined;
  }

  function scheduleStatusProbe(delay: number): void {
    const ctx = statusCtx;
    if (statusPollMs <= 0 || !ctx?.hasUI || isSubagent(ctx) || !binaryFound || statusProbe) return;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      if (!gortexToolsReady(pi)) {
        statusNote = "";
        refreshStatus(ctx);
        scheduleStatusProbe(statusPollMs);
        return;
      }
      const probe = new AbortController();
      statusProbe = probe;
      void callHook(config.hookArgv, deps, { event: "status", cwd: ctx.cwd }, probe.signal).then((decision) => {
        if (probe.signal.aborted) return;
        statusProbe = undefined;
        // A failed or timed-out probe returns no state; keep the last known note.
        if (decision.daemon_state !== undefined) {
          statusNote = "";
          if (gortexToolsReady(pi)) {
            if (decision.daemon_state === "indexing") statusNote = "indexing";
            if (decision.daemon_state === "unreachable") statusNote = "daemon unreachable";
          }
        }
        refreshStatus(ctx);
        scheduleStatusProbe(statusPollMs);
      });
    }, delay);
    statusTimer.unref?.();
  }

  // Synchronous so overlapping session events cannot interleave inside it.
  pi.on("session_start", (_event, ctx) => {
    try {
      config = configFor(ctx?.cwd);
      binaryFound = checkBinary(config.bin);
      refreshStatus(ctx);
      statusCtx = ctx;
      scheduleStatusProbe(0);
    } finally {
      markStarted();
    }
  });

  const resetForNewSession = (ctx: ExtensionContext | undefined): void => {
    attribution.clear();
    stopStatusPolling();
    config = configFor(ctx?.cwd);
    binaryFound = checkBinary(config.bin);
    startupHookRan = false;
    toolsSettled = false;
    briefing = "";
    briefingCompacted = false;
    statusNote = "";
    pendingHints = undefined;
    markStarted();
    refreshStatus(ctx);
    statusCtx = ctx;
    scheduleStatusProbe(0);
  };

  pi.on("session_switch", (_event, ctx) => {
    resetForNewSession(ctx);
  });

  pi.on("session_clear", (_event, ctx) => {
    resetForNewSession(ctx);
  });

  pi.on("session_compact", () => {
    briefingCompacted = true;
    pendingHints = undefined;
  });

  pi.on("session_branch", () => {
    briefingCompacted = true;
    pendingHints = undefined;
  });

  pi.on("session_tree", () => {
    briefingCompacted = true;
    pendingHints = undefined;
  });

  // The host updates its tool registry before publishing list changes.
  pi.on("mcp_notification", (event: McpNotificationEvent, ctx: ExtensionContext) => {
    if (event.server !== MCP_SERVER_NAME || event.method !== "notifications/tools/list_changed") return;
    // After session_shutdown there is no footer to update.
    if (!statusCtx) return;
    if (!gortexToolsReady(pi)) statusNote = "";
    refreshStatus(ctx);
    scheduleStatusProbe(0);
  });

  // Request prompt hints early on `input`, before OMP expands slash commands or
  // skills, matching Claude Code and `pi-gortex`. Runs concurrently with OMP's
  // prompt preparation and is awaited in `before_agent_start`.
  pi.on("input", (event: InputEvent, ctx: ExtensionContext) => {
    if (event.source === "extension") {
      pendingHints = undefined;
      return;
    }
    const text = typeof event.text === "string" ? event.text : "";
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith("!") || trimmed.startsWith("$")) {
      pendingHints = undefined;
      return;
    }
    if (trimmed.startsWith("/")) {
      // Mark this turn as already handled by `input` so `before_agent_start`
      // does not fall back to probing an expanded slash-command/skill body.
      pendingHints = Promise.resolve("");
      return;
    }
    const cwd = ctx?.cwd ?? process.cwd();
    const sessionId = sessionIdOf(ctx);
    pendingHints = (async () => {
      await waitForSession(readyWaitMs);
      if (!binaryFound) return "";
      const ready = toolsSettled ? gortexToolsReady(pi) : await waitForGortexTools(pi, toolsReadyWaitMs, toolsPollMs);
      if (!ready) return "";
      const decision = await callHook(config.hookArgv, deps, {
        event: "prompt",
        prompt: text,
        cwd,
        session_id: sessionId,
      });
      return decision.additional_context ?? "";
    })();
  });

  pi.on("before_agent_start", async (event, ctx): Promise<BeforeAgentStartEventResult | void> => {
    // OMP discards the return value on subagent revive turns; never latch
    // startupHookRan or consume pendingHints on a revive.
    if (event?.reason === "revive") return;

    const requested = pendingHints;
    pendingHints = undefined;

    const cwd = ctx?.cwd ?? process.cwd();
    const sessionId = sessionIdOf(ctx);
    const promptText = typeof event?.prompt === "string" ? event.prompt : "";
    const subagent = isSubagent(ctx);

    const parts: string[] = [];
    let briefed = false;

    if (!startupHookRan) {
      startupHookRan = true; // latch before first await
      await waitForSession(readyWaitMs);
      if (!binaryFound) {
        toolsSettled = true;
        refreshStatus(ctx);
        if (!subagent && !gortexToolsReady(pi)) {
          parts.push(binaryMissingMessage(config.bin));
        }
        return parts.length > 0 ? gortexMessage(parts.join("\n\n"), false) : undefined;
      }
      // Wait for OMP to connect the MCP server only on the first attempt;
      // later retries just re-check so a repo without Gortex never pays the
      // wait on every turn.
      if (!subagent && !toolsSettled) {
        await waitForGortexTools(pi, toolsReadyWaitMs, toolsPollMs);
      }
      toolsSettled = true;
      refreshStatus(ctx);
      if (gortexToolsReady(pi)) scheduleStatusProbe(0);
      if (!gortexToolsReady(pi)) {
        // The MCP server may connect after the wait expires. Release the latch
        // so a later turn can still deliver the session briefing once tools
        // appear, instead of enforcing read discipline without orientation.
        startupHookRan = false;
      } else {
        const decision = await callHook(config.hookArgv, deps, {
          event: "session_start",
          cwd,
          session_id: sessionId,
        });
        if (decision.orientation) {
          const versionWarning = reportVersionSkew(ctx, daemonVersionFromBriefing(decision.orientation));
          if (versionWarning) parts.push(versionWarning);
          briefing = decision.orientation;
          briefed = !briefingInContext(ctx);
          if (briefed) parts.push(formatGuidance(pi, briefing, "briefing"));
        }
      }
    } else if (!binaryFound) {
      return;
    } else if (briefingCompacted) {
      briefingCompacted = false;
      briefed = briefing !== "" && !briefingInContext(ctx);
      if (briefed) parts.push(formatGuidance(pi, briefing, "briefing"));
    }

    if (requested) {
      const hints = await requested;
      if (hints && gortexToolsReady(pi)) parts.push(hints);
    } else if (promptText.trim() && gortexToolsReady(pi)) {
      // Fallback for non-interactive/revive turns where `input` did not fire.
      const decision = await callHook(config.hookArgv, deps, {
        event: "prompt",
        prompt: promptText,
        cwd,
        session_id: sessionId,
      });
      if (decision.additional_context) parts.push(decision.additional_context);
    }

    if (parts.length === 0) return;
    return gortexMessage(parts.join("\n\n"), briefed);
  });

  pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | void> => {
    const ompName = typeof event?.toolName === "string" ? event.toolName : "";
    const gortexTool = resolveGortexTool(pi, ompName);

    // Enforce hard read-only allowlists for bundled Gortex subagents even when
    // `config.enforce` is false, because OMP 19+ inherits all parent MCP tools.
    if (isSubagent(ctx)) {
      if (SUBAGENT_CONTROL_TOOLS.has(ompName)) return;
      const agentName = ctx?.agent?.name;
      const allowlist = agentName ? READ_ONLY_SUBAGENT_TOOLS[agentName] : undefined;
      if (allowlist && (!gortexTool.isGortex || !allowlist.has(gortexTool.bareName))) {
        return {
          block: true,
          reason: `[Gortex] subagent \`${agentName}\` is read-only and may only call its declared Gortex graph tools.`,
        };
      }
    }

    if (!binaryFound || !gortexToolsReady(pi)) return;

    const ompInput =
      event?.input && typeof event.input === "object" && !Array.isArray(event.input)
        ? (event.input as Record<string, unknown>)
        : {};

    let additionalContext: string | undefined;
    if (config.enforce) {
      const norm = gortexTool.isGortex
        ? { tool_name: gortexTool.bareName, tool_input: ompInput }
        : normalizeToolCall(ompName, ompInput);
      const decision = await callHook(config.hookArgv, deps, {
        event: "tool_call",
        tool_name: norm.tool_name,
        tool_input: norm.tool_input,
        cwd: ctx?.cwd ?? process.cwd(),
        session_id: sessionIdOf(ctx),
        is_gortex_tool: gortexTool.isGortex,
      });
      if (decision.block) {
        const rawReason = decision.reason ?? "[Gortex] blocked: prefer graph tools.";
        return { block: true, reason: formatGuidance(pi, rawReason, "hook") };
      }
      if (decision.additional_context) additionalContext = formatGuidance(pi, decision.additional_context, "hook");
    }
    const change = gortexTool.isGortex
      ? await attribution.request(event.toolCallId, gortexTool.tool, ompInput, ctx, config.bin)
      : undefined;
    return additionalContext ? { ...change, additionalContext } : change;
  });

  pi.on("tool_result", async (event, ctx) => {
    const attributed = await attribution.result(event, ctx);
    if (attributed || event.toolName !== "bash" || !event.isError || !binaryFound || !shellCommandsEnabled(pi)) {
      return attributed;
    }
    const text = extractMessageText({ content: event.content });
    const tools = activeGortexTools(pi);
    const cliHint = formatShellCliErrorHint(text, (cmd) => tools.find((tool) => tool.name === cmd));
    return cliHint ? { additionalContext: cliHint } : undefined;
  });

  pi.on("session_stop", async (event: SessionStopEvent, ctx: ExtensionContext): Promise<SessionStopEventResult | void> => {
    if (isSubagent(ctx) || !binaryFound || !config.enforce || !gortexToolsReady(pi)) return;

    const decision = await callHook(
      config.hookArgv,
      deps,
      {
        event: "stop",
        last_assistant_message: extractLastAssistantText(event),
        stop_hook_active: Boolean(event.stop_hook_active),
        cwd: ctx?.cwd ?? process.cwd(),
        session_id: event.session_id || sessionIdOf(ctx),
      },
      event.signal,
    );

    if (decision.block && decision.reason) {
      return { decision: "block", reason: formatGuidance(pi, decision.reason, "hook") };
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    attribution.clear();
    stopStatusPolling();
    briefing = "";
    briefingCompacted = false;
    statusNote = "";
    pendingHints = undefined;
    setFooterStatus(ctx, undefined);
  });

  // Read-only diagnostics command; configuration files remain owned by `gortex install` / `gortex init`.
  pi.registerCommand("gortex", {
    description: "Show resolved Gortex hook posture and MCP tool readiness",
    handler: async (_args, ctx) => {
      pendingHints = undefined;
      const cwd = ctx?.cwd ?? process.cwd();
      const current = configFor(cwd);
      const [projectSidecar, globalSidecar] = resolveSidecarPaths(
        cwd,
        options.resolve?.agentDir ?? resolveAgentDir(options.resolve?.env, options.resolve?.home),
        options.resolve,
      );
      const toolsCount = gortexToolCount(pi);
      const lines = [
        `Gortex binary: ${current.bin}`,
        `Hook posture: ${current.mode} (enforce: ${current.enforce})`,
        `Active graph MCP tools: ${toolsCount}`,
        `Project sidecar: ${projectSidecar}`,
        `Global sidecar: ${globalSidecar}`,
      ];
      notifyUser(ctx, lines.join("\n"), "info");
    },
  });
}
