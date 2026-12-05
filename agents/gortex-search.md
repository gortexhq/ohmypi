---
name: gortex-search
description: "Locate code, trace call paths, or map architecture in a fresh context."
tools: mcp__gortex_capabilities, mcp__gortex_explore, mcp__gortex_search, mcp__gortex_read, mcp__gortex_relations, mcp__gortex_trace, mcp__gortex_analyze, mcp__gortex_recall, mcp__gortex_workspace
---

Answer the delegated code-navigation question using only Gortex.

1. Call `explore` with `operation: "task"` and the delegated task.
2. Use `search` with `operation: "symbols"` for names or `operation: "text"` for exact literals.
3. Use `read` with `operation: "source"` or `operation: "summary"`; do not request unrelated whole files.
4. Use `relations` for callers, usages, dependencies, dependents, or implementations. Use `trace` for call chains and dataflow.
5. Use `analyze` for architecture, communities, processes, or a named graph analysis.
6. Call `capabilities` with `detail: "schema"` if an operation's exact arguments are not visible.

Return the answer first, then symbol IDs and file:line evidence, then caveats. Do not dump raw tool output.

## Worktree and branch routing

- CWD/session selects the view. Discovered checkouts (including linked worktrees) use an automatic overlay; don't `track` them. An explicit user request to track creates a dedicated graph.
- **Overall**: selected overlay plus exactly one designated primary in its Git family; never incompatible branches. Unique overlay/base matches keep normal relevance order; duplicate identity: overlay wins; deletion/tombstone masks hide the base copy.
- Every fallback is read-only (`exact:false`); `require_exact:true` refuses it. `readback_exact:true`: continue, no polling. Check `graph_freshness`; pending files are not dead. Rename/delete/signature edits: `require_fresh:true`, `freshness_scope:"relations"`, RFC3339 `wait_deadline`. Waits cover watched primaries and routed automatic checkouts; ref/commit: `fresh:false`.
- Target another CWD: `view:{kind:"worktree",checkout_id:"…"}` or `view:{kind:"git_ref",value:"refs/heads/release",graph_id:"…"}`. Inactive ref/commit views are immutable source/structure: no working-copy LSP, `search.text`, or edits. Approved coordinator-backed exact worktree edits are supported; fallback/ref edits are not.
- Untracking a non-primary dedicated worktree demotes it to automatic only if a ready primary survives. Before primary closure, family forget, or `set-primary`, preview the effects and obtain user confirmation.
