# Architecture

How `ohmypi-gortex` is built and why each piece is shaped the way it is.

## Two channels

Gortex speaks MCP and owns a shared hook protocol (`gortex hook --agent=oh-my-pi`). Oh My Pi (OMP) supports native MCP through `.omp/mcp.json` and `~/.omp/agent/mcp.json`, so responsibilities split cleanly:

1. **Tool channel (OMP native MCP):** `gortex init` and `gortex install` register `mcpServers.gortex` in `.omp/mcp.json` / `<agentDir>/mcp.json` (`0600`). OMP spawns `gortex mcp`, discovers tools (tagged with `ToolInfo.mcpServerName === "gortex"` and `ToolInfo.mcpToolName`), and manages process lifecycle.
2. **Hook, subagents & UX channel (`ohmypi-gortex`):** This plugin does not write repository sources or settings. For an original batch commit it checks the disk digest, reverses the reported byte replacements in memory using the tool input, and checks the original digest. Only verified intervals enter omp's existing change journal under the calling agent. No file contents travel in the evidence. It also provides:
   - Read-only graph subagents (`agents/gortex-search.md`, `agents/gortex-impact.md`), auto-discovered by OMP's `omp-plugins` provider and declared in `.omp-plugin/marketplace.json`.
   - Declarative settings (`omp.settings` in `package.json`) configurable via `omp plugin config` and `.omp/plugin-overrides.json`.
   - Session orientation briefings (re-injected after compaction and `/clear`, and reset on `session_switch` / `session_clear`) as a hidden session message so prompt prefix caching stays intact and non-Gortex repos stay untouched.
   - Schema-derived OMP shell-CLI flag guidance (`src/tool-cli-hints.ts`): when `bash` is active alongside Gortex MCP tools declaring nested object properties, appends a concise dotted-flag vs `--json` note to the session briefing and matching hook messages, and attaches exact flag recovery on `bash` `unknown flag` failures in `tool_result` without changing OMP's `tool-cli` parser.
   - Pre-skill-expansion prompt symbol hints on `input` (with a `before_agent_start` fallback for non-interactive/revive turns).
   - Read-discipline enforcement on `tool_call` via OMP's native `ToolCallEventResult.additionalContext` and `block`.
   - Turn-end claim verification via OMP's native `session_stop` event with `AbortSignal` support.
   - The TUI footer samples active tools and updates immediately when OMP reports a tool-list change. While Gortex tools are active, it polls readiness through the lightweight, read-only Gortex hook status probe. OMP’s modern MCP stream negotiates standard notifications only.

## Read discipline & tool identity

OMP built-in tool names (`read`, `write`, `edit`, `bash`, `shell`, `grep`, `glob`, `find`, `ls`, `task`, `subagent`) and input aliases (`path`, `filePath`, `query`, `glob`, `cmd`, `script`) are normalized in `src/hook.ts` to Gortex's canonical vocabulary before calling `gortex hook --agent=oh-my-pi`, so the Go side shares Pi's neutral bridge core verbatim.

Gortex MCP tools are detected via OMP's `ToolInfo.mcpServerName === "gortex"` (falling back to prefix matching) and forwarded with `is_gortex_tool: true` and their bare daemon tool name (`ToolInfo.mcpToolName`), keeping Gortex's `read`/`edit` distinct from OMP's built-in `read`/`edit`.

## Subagent vs main session

OMP distinguishes spawned subagents via `ctx.agent.kind === "sub"`. Subagents never overwrite the main session's TUI footer or emit UI notifications, and skip first-turn MCP polling and `session_stop`, while still enforcing read discipline on `tool_call` when Gortex MCP tools are loaded.

Because OMP 19+ appends every parent MCP proxy tool to subagents via `alwaysInclude` (and marks MCP-only custom agents `readOnly: false`), `src/index.ts` enforces the declared read-only tool allowlist for `gortex-search` and `gortex-impact` directly in `tool_call` independently of `config.enforce` (while exempting OMP's read-only `yield` completion tool).

## Configuration & security

Every setting resolves at runtime on `session_start`, first hit wins:

`environment` (`GORTEX_BIN`, `GORTEX_HOOK_MODE`, `GORTEX_ENFORCE`) → `<cwd>/.omp/plugin-overrides.json` → `<cwd>/.omp/gortex.json` → `<pluginsDir>/omp-plugins.lock.json` → `<agentDir>/gortex.json` → defaults (`gortex`, `deny`, `enforce: true`).

A checked-out repository must never choose the executable OMP spawns, so neither `.omp/plugin-overrides.json` nor `.omp/gortex.json` may set `bin`.

## Failure posture

Fail open everywhere. Missing binary, offline daemon, absent MCP tools, malformed sidecars, hook timeouts, or aborted signals never crash or block OMP's built-in tools without a graph replacement.
