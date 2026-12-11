import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionContext, ToolCallEventResult, ToolInfo, ToolResultEvent, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { resolveExecutable } from "./runtime.ts";

const META = "io.github.zzet.gortex/commit-evidence";
const LIMIT = 4 << 20;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Use the native MCP launch installed by Gortex, not a server with a similar tool name. */
export async function nativeGortex(cwd: string, bin: string): Promise<boolean> {
  // Optional host subpaths: older omp installations can still run the rest of the plugin.
  const { loadAllMCPConfigs } = await import("@oh-my-pi/pi-coding-agent/mcp/config");
  const { configs, sources } = await loadAllMCPConfigs(cwd, { allowedServers: ["gortex"] });
  const config = configs.gortex;
  if (sources.gortex?.provider !== "native" || !config || !("command" in config) || config.args?.length !== 1 || config.args[0] !== "mcp") return false;
  // Resolve the installed launcher, not one shadowed by a project's cwd, PATH or preload settings.
  if (config.cwd || (/[\\/]/.test(config.command) && !path.isAbsolute(config.command)) ||
    Object.keys(config.env ?? {}).some(key => key !== "GORTEX_INDEX_WORKERS")) return false;
  const expected = resolveExecutable(bin);
  const command = resolveExecutable(config.command);
  return !!expected && !!command && path.relative(await realpath(expected), await realpath(command)) === "";
}

function within(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function evidenceRoot(cwd: string, view: Record<string, unknown> | undefined, proof: Record<string, unknown>): Promise<string | undefined> {
  if (view?.checkout_id !== undefined && view.checkout_id !== proof.checkout_id) return;
  const requested = view?.path ?? proof.checkout_root ?? cwd;
  if (typeof requested !== "string" || !path.isAbsolute(requested)) return;
  const root = await realpath(requested);
  if (view?.path !== undefined) return typeof proof.checkout_root === "string" && path.relative(root, await realpath(proof.checkout_root)) !== "" ? undefined : root;
  const session = await realpath(cwd);
  if (proof.checkout_root !== undefined && within(session, root)) return root;
  // Older hosts without the native worktree API cannot authorize an implicit sibling.
  const { git } = await import("@oh-my-pi/pi-natives/vcs");
  const from = git(session)?.info();
  if (proof.checkout_root === undefined) return from?.repoRoot ?? session;
  const target = git(root)?.info();
  if (from && target && path.relative(root, target.repoRoot) === "" && path.relative(from.commonDir, target.commonDir) === "") return root;
}

/** Read at most one bounded regular file; a changed postimage is not attribution evidence. */
async function afterImage(file: string, digest: string): Promise<string | null | undefined> {
  if (!digest) {
    try { await lstat(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; }
    return;
  }
  if (!/^[a-f0-9]{64}$/.test(digest) || !(await lstat(file)).isFile()) return;
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > LIMIT) return;
    const data = Buffer.allocUnsafe(stat.size + 1);
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await fd.read(data, size, data.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) return;
    const bytes = data.subarray(0, size);
    if (!bytes.includes(0) && createHash("sha256").update(bytes).digest("hex") === digest) return decoder.decode(bytes);
  } finally { await fd.close(); }
}

interface Invocation { dir: string; cwd: string; actor: string; parent?: string; view?: Record<string, unknown>; transaction?: unknown; tool: string }
const callKey = (id: string, ctx: ExtensionContext) => JSON.stringify([ctx.sessionManager.getSessionId(), ctx.agent.id, id]);

/** Pending calls only, never a second journal. Taking the entry prevents duplicate result delivery from recording twice. */
export class BatchAttribution {
  private readonly pending = new Map<string, Invocation>();
  constructor(private readonly trusted = nativeGortex) {}
  clear(): void { this.pending.clear(); }

  async request(id: string, tool: ToolInfo | undefined, args: Record<string, unknown>, ctx: ExtensionContext, bin: string): Promise<ToolCallEventResult | undefined> {
    if (tool?.mcpServerName !== "gortex" || tool.sourceInfo?.source !== "mcp") return;
    const legacy = tool.mcpToolName === "batch_edit";
    if (!legacy && !(tool.mcpToolName === "edit" && args.operation === "batch")) return;
    const opts = object(args.options) ? args.options : undefined;
    const edits = legacy ? args.edits : args.changes;
    const schema = tool.parameters as unknown;
    if (!Array.isArray(edits) || !edits.length || args.dry_run || (legacy ? args.status_only : opts?.status_only) ||
      (args.commit_evidence !== undefined && args.commit_evidence !== "v1") || !object(schema) || !object(schema.properties) ||
      !object(schema.properties.commit_evidence) || !Array.isArray(schema.properties.commit_evidence.enum) || !schema.properties.commit_evidence.enum.includes("v1")) return;
    const dir = ctx.sessionManager.getArtifactsDir();
    if (!dir || !ctx.agent.id || !(await this.trusted(ctx.cwd, bin).catch(() => false))) return;
    // Approval refusals need not produce a result event. Bound abandoned correlations; evicted calls fail closed.
    if (this.pending.size >= 256) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(callKey(id, ctx), { dir, cwd: ctx.cwd, actor: ctx.agent.id, parent: ctx.agent.parentId,
      view: object(args.view) ? args.view : undefined, transaction: legacy ? args.transaction_id : opts?.transaction_id, tool: tool.name });
    return { input: { ...args, commit_evidence: "v1" } };
  }

  async result(event: ToolResultEvent, ctx: ExtensionContext): Promise<ToolResultEventResult | undefined> {
    const details = event.details;
    if (!object(details) || !object(details.mcpMeta) || !(META in details.mcpMeta)) {
      if (this.pending.size && this.pending.delete(callKey(event.toolCallId, ctx)) && !event.isError) {
        return { additionalContext: "Gortex: no new committed interval was supplied; nothing was journaled for this call." };
      }
      return;
    }
    // Stock omp keeps result metadata in details. Strip private bytes synchronously, including on late/foreign/error results.
    const proof = details.mcpMeta[META];
    delete details.mcpMeta[META];
    const key = callKey(event.toolCallId, ctx);
    const call = this.pending.get(key);
    this.pending.delete(key);
    let complete = false;
    if (call && call.tool === event.toolName && !event.isError && details.serverName === "gortex" && details.provider === "native" &&
      (details.mcpToolName === "edit" || details.mcpToolName === "batch_edit") && object(proof) && proof.version === "v1" &&
      proof.disk_status === "committed" && typeof proof.transaction_id === "string" && proof.transaction_id &&
      (call.transaction === undefined || call.transaction === proof.transaction_id) && Array.isArray(proof.files)) {
      try { complete = await this.record(call, proof, proof.files); } catch { /* The edit already committed; unverified files stay out. */ }
    }
    return complete ? { details } : { details, additionalContext: "Gortex: files without verified commit evidence were not added to the selective draft." };
  }

  private async record(call: Invocation, proof: Record<string, unknown>, files: unknown[]): Promise<boolean> {
    const root = await evidenceRoot(call.cwd, call.view, proof);
    if (!root) return false;
    // Resolve the running host's journal, only on versions that supply selective commits.
    const { ChangeJournal } = await import("@oh-my-pi/pi-coding-agent/commit/selective/journal");
    const journal = ChangeJournal.at(call.dir);
    const seen = new Set<string>();
    let budget = 2 * LIMIT;
    let complete = !proof.omitted;
    for (const item of files) {
      if (!object(item) || typeof item.path !== "string" || !path.isAbsolute(item.path) || !within(root, item.path) ||
        within(journal.dir, item.path) || path.relative(root, item.path).split(path.sep).some(p => p.toLowerCase() === ".git") ||
        (item.before !== null && typeof item.before !== "string") || typeof item.after_sha256 !== "string") { complete = false; continue; }
      const file = path.normalize(item.path);
      const before = item.before;
      const bytes = before === null ? 0 : Buffer.byteLength(before);
      if (seen.has(file) || bytes > budget || bytes > LIMIT || before?.includes("\0") ||
        (before === null ? "" : createHash("sha256").update(before).digest("hex")) !== item.before_sha256) { complete = false; continue; }
      seen.add(file);
      budget -= bytes;
      const parent = path.dirname(file);
      const real = await realpath(parent).catch(() => undefined);
      if (!real || path.relative(real, parent) !== "") { complete = false; continue; }
      const after = await afterImage(file, item.after_sha256).catch(() => undefined);
      if (after === undefined) { complete = false; continue; }
      journal.recordChange({ agent: call.actor, parent: call.parent, tool: "edit.batch", path: file, before, after });
    }
    await journal.flush();
    return complete;
  }
}
