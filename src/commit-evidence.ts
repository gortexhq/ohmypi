import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionContext, ToolCallEventResult, ToolInfo, ToolResultEvent, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { resolveExecutable } from "./runtime.ts";

const META = "gortex/commit_evidence";
const MAX_REPLACEMENTS = 1024;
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
async function afterImage(file: string, digest: string): Promise<Buffer | undefined> {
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
    if (!bytes.includes(0) && createHash("sha256").update(bytes).digest("hex") === digest) return bytes;
  } finally { await fd.close(); }
}

/**
 * Undo request items last first. Within one replace_all, offsets already include
 * earlier occurrences' size changes, so undo all its matches in one forward copy.
 * The two digests certify the endpoints; no file is written during reconstruction.
 */
function reconstruct(after: Buffer, changes: unknown[], edits: unknown[], digest: string): string | undefined {
  let image = after;
  for (let end = changes.length; end > 0;) {
    const last = changes[end - 1];
    if (!object(last) || typeof last.edit_index !== "number" || !Number.isSafeInteger(last.edit_index)) return;
    const edit = edits[last.edit_index];
    if (!object(edit)) return;
    const op = edit.op ?? ("path" in edit ? "edit_file" : "edit_symbol");
    if (op !== "edit_file" && op !== "edit_symbol") return;
    const from = op === "edit_file" ? edit.old_string : edit.old_source;
    const to = op === "edit_file" ? edit.new_string : edit.new_source;
    if (typeof from !== "string" || typeof to !== "string" || from.includes("\0")) return;

    let start = end - 1;
    while (start > 0) {
      const prev = changes[start - 1];
      if (!object(prev) || prev.edit_index !== last.edit_index) break;
      start--;
    }
    const count = end - start;
    if (count > 1 && (op !== "edit_file" || edit.replace_all !== true)) return;
    const removed = Buffer.byteLength(from), inserted = Buffer.byteLength(to);
    const length = image.length + count * (removed - inserted);
    if (length < 0 || length > LIMIT || count * inserted > image.length) return;
    const replacement = Buffer.from(to);
    const original = Buffer.from(from);
    const previous = Buffer.allocUnsafe(length);
    let read = 0, write = 0;
    for (let i = start; i < end; i++) {
      const change = changes[i];
      if (!object(change) || change.inserted_bytes !== inserted) return;
      const offset = change.offset;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < read || offset + inserted > image.length ||
          !image.subarray(offset, offset + inserted).equals(replacement)) return;
      write += image.copy(previous, write, read, offset);
      write += original.copy(previous, write);
      read = offset + inserted;
    }
    image.copy(previous, write, read);
    image = previous;
    end = start;
  }
  if (createHash("sha256").update(image).digest("hex") === digest) return decoder.decode(image);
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
    // Consume the evidence without retaining it in the transcript.
    const proof = details.mcpMeta[META];
    delete details.mcpMeta[META];
    const key = callKey(event.toolCallId, ctx);
    const call = this.pending.get(key);
    this.pending.delete(key);
    let complete = false;
    const input = event.input;
    const edits = object(input) ? (details.mcpToolName === "edit" ? input.changes : input.edits) : undefined;
    if (call && call.tool === event.toolName && !event.isError && details.serverName === "gortex" && details.provider === "native" &&
      (details.mcpToolName === "edit" || details.mcpToolName === "batch_edit") && object(proof) && proof.version === "v1" &&
      proof.disk_status === "committed" && typeof proof.transaction_id === "string" && proof.transaction_id &&
      (call.transaction === undefined || call.transaction === proof.transaction_id) && Array.isArray(proof.files) && Array.isArray(edits)) {
      try { complete = await this.record(call, proof, proof.files, edits); } catch { /* The edit already committed; unverified files stay out. */ }
    }
    return complete ? { details } : { details, additionalContext: "Gortex: files without verified commit evidence were not added to the selective draft." };
  }

  private async record(call: Invocation, proof: Record<string, unknown>, files: unknown[], edits: unknown[]): Promise<boolean> {
    const root = await evidenceRoot(call.cwd, call.view, proof);
    if (!root) return false;
    // Resolve the running host's journal, only on versions that supply selective commits.
    const { ChangeJournal } = await import("@oh-my-pi/pi-coding-agent/commit/selective/journal");
    const journal = ChangeJournal.at(call.dir);
    const seen = new Set<string>();
    let remaining = MAX_REPLACEMENTS;
    let complete = true;
    for (const item of files) {
      if (!object(item) || typeof item.path !== "string" || !path.isAbsolute(item.path) || !within(root, item.path) ||
        within(journal.dir, item.path) || path.relative(root, item.path).split(path.sep).some(p => p.toLowerCase() === ".git") ||
        typeof item.before_sha256 !== "string" || typeof item.after_sha256 !== "string" || item.reason !== undefined ||
        !Array.isArray(item.replacements) || !item.replacements.length || item.replacements.length > remaining) { complete = false; continue; }
      const file = path.normalize(item.path);
      if (seen.has(file)) { complete = false; continue; }
      seen.add(file);
      remaining -= item.replacements.length;
      const parent = path.dirname(file);
      const real = await realpath(parent).catch(() => undefined);
      if (!real || path.relative(real, parent) !== "") { complete = false; continue; }
      const image = await afterImage(file, item.after_sha256).catch(() => undefined);
      if (!image) { complete = false; continue; }
      try {
        const before = reconstruct(image, item.replacements, edits, item.before_sha256);
        if (before === undefined) { complete = false; continue; }
        journal.recordChange({ agent: call.actor, parent: call.parent, tool: "edit.batch", path: file, before, after: decoder.decode(image) });
      } catch (error) {
        if (!(error instanceof TypeError)) throw error; // invalid UTF-8 is not a text snapshot
        complete = false;
      }
    }
    await journal.flush();
    return complete;
  }
}
