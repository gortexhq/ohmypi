# ohmypi-gortex

An **OMP-native** plugin for [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) that integrates [Gortex](https://github.com/zzet/gortex) across OMP's full plugin surface:

- **Read-only graph subagents (`agents/gortex-search.md`, `agents/gortex-impact.md`)**: scoped strictly to OMP's `mcp__gortex_*` tools for fresh-context code navigation and change-impact analysis.
- **Declarative OMP settings (`omp.settings`)**: configure `hook_mode`, `enforce`, and `bin` natively via `omp plugin config` / `.omp/plugin-overrides.json`, layered with `gortex.json` sidecars and environment variables.
- **Session briefing**: fetches Gortex's repository orientation once per session (re-injected after compaction and reset on `session_switch` / `session_clear`) as a hidden session message so prompt prefix caching stays intact.
- **Pre-expansion prompt symbol hints**: fires the prompt hook early on OMP's `input` event (before slash/skill expansion) and waits briefly on turn 1 for Gortex MCP tools to finish connecting.
- **Read discipline & subagent awareness**: forwards `tool_call` events to `gortex hook --agent=oh-my-pi` (block or OMP's native `additionalContext`). Respects `ctx.agent.kind === "sub"` so subagents keep read discipline without polluting main-session UI.
- **Stop verification**: uses OMP's native `session_stop` event with `AbortSignal` support.
- **Live TUI status bar** shows posture, active Gortex MCP tool count, and daemon readiness. The extension samples OMP's active tools and runs a lightweight readiness probe while Gortex tools are active.
- **Read-only status command**: `/gortex` displays the resolved binary, posture, sidecar paths, and loaded Gortex MCP tool count.
- **Selective commits**: on stock omp 19.5.0, a native local `gortex mcp` server can attribute verified batch edits to the calling agent, including in linked worktrees. The plugin prefers `commit_evidence: "v2"` for reversible LF/CRLF conversions, falls back to `v1` for exact edits, and sends no opt-in to servers advertising neither. Whole-file operations, incomplete evidence and changed disk images stay out. Later formatter rewrites remain subject to omp's Review rules.

## Install

The hook plugin requires Gortex 0.64.13 or later. Gortex 0.64.12 supports OMP’s native MCP connection only.

Configure OMP's MCP server via Gortex (`gortex install` for user-global `<agentDir>/mcp.json`, or `gortex init` for project `.omp/mcp.json`), then install the hook plugin:

```bash
omp plugin install github:gortexhq/ohmypi
```

Or link locally during development:

```bash
bun install
omp plugin link .
```

## Configure

Zero configuration required. Every value resolves at runtime on `session_start`, first hit wins:

`environment` → `<session cwd>/.omp/plugin-overrides.json` → `<session cwd>/.omp/gortex.json` → `<pluginsDir>/omp-plugins.lock.json` → `<agentDir>/gortex.json` → defaults

| Setting / sidecar key | Environment | Default | Meaning |
|---|---|---|---|
| `bin` | `GORTEX_BIN` | `gortex` on `PATH` | The `gortex` binary. Global layers only — neither `.omp/plugin-overrides.json` nor `.omp/gortex.json` can set `bin`. `~` expands; relative paths resolve against the file's directory (or session `cwd` for `GORTEX_BIN`). |
| `hook_mode` | `GORTEX_HOOK_MODE` | `deny` | Posture: `deny`, `enrich`, `consult-unlock`, `nudge` (`adaptive-nudge` alias). |
| `enforce` | `GORTEX_ENFORCE` | `true` | `false` keeps the session briefing and disables `tool_call` / `session_stop` enforcement. |

Agent directory resolution matches OMP 19+ and Gortex's Go adapter:
1. Named non-default `$OMP_PROFILE` / `$PI_PROFILE` → `~/<$PI_CONFIG_DIR || ".omp">/profiles/<profile>/agent` (takes precedence over `$PI_CODING_AGENT_DIR`)
2. Default profile with `$PI_CODING_AGENT_DIR` (with `~` expansion)
3. Default profile fallback → `~/<$PI_CONFIG_DIR || ".omp">/agent`

Plugins directory resolution honors `$XDG_DATA_HOME/omp` on Linux/macOS when present (created by `omp config init-xdg`), otherwise `<profileRoot>/plugins`.

### Reduce tool discovery calls

OMP connects to Gortex over MCP. By default, with `bash` enabled, OMP lists Gortex tools as commands in its embedded shell and asks the model to run `--help` before using a summary-only command. These aren't executables on your `PATH`.

**Recommended for frequent Gortex use:** merge this into your project's `.omp/config.yml` and start a new session:

```yaml
tools:
  commandDocs: builtins
  commandInline: ["mcp__gortex_*"]
```

OMP includes help for built-ins and matching commands in the prompt, subject to its size limits. Other MCP servers keep on-demand help. `commandInline` has no effect in the default `catalog` mode. Commands still take flags or a full MCP argument object, for example:

```sh
mcp__gortex_explore --json '{"operation":"task","task":"Trace the login flow"}'
```

**For direct tool calls instead**, use this alternative in `.omp/config.yml`:

```yaml
tools:
  commands: false
```

OMP sends **all enabled tools** as top-level tools, not just Gortex, so more schemas use prompt space. Neither option changes Gortex's MCP connection or hook enforcement. If an operation's exact fields are still unclear, request just that operation from `capabilities` with `domain`, `operation`, and `detail: "schema"`.

### After a batch edit

A committed disk write, graph publication and the selective draft are separate. A pending graph does not prevent verified edits from entering the draft. To check publication, use `change` with `operation: "receipt"` and `options.transaction_id` from the batch. `change.detect` reports Git changes, not publication status.

If the plugin reports an exclusion, review the omitted edits manually. For example, a v1 server cannot provide reversible evidence when it normalizes line endings. Waiting for the graph or replaying the edit will not supply missing commit evidence.

## Development

```bash
bun install
bun run check   # typecheck + unit tests
```

## Support Gortex

[Sponsor Gortex on GitHub](https://github.com/sponsors/zzet?metadata_campaign=gortex_ohmypi_readme) to help us test hooks and batch edits against new OMP releases.

## License

Apache License 2.0, the same license as [gortex](https://github.com/zzet/gortex).
