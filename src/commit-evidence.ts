import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionContext, ToolCallEventResult, ToolInfo, ToolResultEvent, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";
import { resolveExecutable } from "./runtime.ts";

const META = "gortex/commit_evidence";
const MAX_REPLACEMENTS = 1024;
const MAX_MASK_BYTES = 64 << 10;
type EvidenceVersion = "v1" | "v2";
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

interface ReplacementBytes { original: Buffer; replacement: Buffer }
interface EvidenceBudget { replacements: number; maskBytes: number }

// Only v2 normalized matches carry EOL data. Derive both images from the
// request; the server supplies newline positions, never replacement text.
function normalizedSpans(from: string, to: string, budget: EvidenceBudget) {
  const oldLF = from.replaceAll("\r\n", "\n");
  const newLF = to.replaceAll("\r\n", "\n");
  let lf: ReplacementBytes | undefined;
  let crlf: ReplacementBytes | undefined;

  return (change: Record<string, unknown>): ReplacementBytes | undefined => {
    const mask = change.crlf_mask;
    if (change.eol === "lf" && mask === undefined) {
      return lf ??= { original: Buffer.from(oldLF), replacement: Buffer.from(newLF) };
    }
    if (change.eol === "crlf" && mask === undefined) {
      return crlf ??= {
        original: Buffer.from(oldLF.replaceAll("\n", "\r\n")),
        replacement: Buffer.from(newLF.replaceAll("\n", "\r\n")),
      };
    }
    if (change.eol !== "mixed" || typeof mask !== "string" || !mask.length ||
        mask.length > 4 * Math.ceil(budget.maskBytes / 3)) return;
    const bits = Buffer.from(mask, "base64");
    if (bits.length > budget.maskBytes || bits.toString("base64") !== mask) return;
    budget.maskBytes -= bits.length;
    // Exactly one bit per LF, least significant first, with zero padding.
    let lines = 0;
    for (let i = oldLF.indexOf("\n"); i >= 0; i = oldLF.indexOf("\n", i + 1)) {
      if (++lines > bits.length * 8) return;
    }
    const used = lines % 8;
    if (bits.length !== Math.ceil(lines / 8) || (used !== 0 && bits[bits.length - 1] >> used)) return;
    let index = 0, crlfs = 0;
    const original = oldLF.replaceAll("\n", () => {
      const cr = (bits[index >> 3] >> (index & 7)) & 1;
      index++;
      crlfs += cr;
      return cr ? "\r\n" : "\n";
    });
    if (crlfs === 0 || crlfs === lines) return;
    const replacement = crlfs * 2 > lines ? newLF.replaceAll("\n", "\r\n") : newLF;
    return { original: Buffer.from(original), replacement: Buffer.from(replacement) };
  };
}

/**
 * Undo request items last first. Within one replace_all, offsets already include
 * earlier occurrences' size changes, so undo all its matches in one forward copy.
 * The two digests certify the endpoints; no file is written during reconstruction.
 */
function reconstruct(after: Buffer, changes: unknown[], edits: unknown[], digest: string,
  version: EvidenceVersion, budget: EvidenceBudget): string | undefined {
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
    if (typeof from !== "string" || typeof to !== "string" || from.includes("\0") ||
        from.length > 2 * LIMIT || to.length > 2 * LIMIT) return;

    let start = end - 1;
    while (start > 0) {
      const prev = changes[start - 1];
      if (!object(prev) || prev.edit_index !== last.edit_index) break;
      start--;
    }
    const count = end - start;
    if (count > 1 && (op !== "edit_file" || edit.replace_all !== true)) return;
    // replace_all can encounter different line endings at each match.
    // Validate the actual inserted bytes before allocating the prior image.
    if (last.eol !== undefined && version !== "v2") return;
    const normalized = last.eol === undefined ? undefined : normalizedSpans(from, to, budget);
    const exact = normalized ? undefined : { original: Buffer.from(from), replacement: Buffer.from(to) };
    const spans: { offset: number; bytes: ReplacementBytes }[] = [];
    let cursor = 0, length = 0;
    for (let i = start; i < end; i++) {
      const change = changes[i];
      if (!object(change) || (exact && (change.eol !== undefined || change.crlf_mask !== undefined))) return;
      const bytes = exact ?? normalized?.(change);
      if (!bytes || change.inserted_bytes !== bytes.replacement.length) return;
      const offset = change.offset;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < cursor ||
          offset + bytes.replacement.length > image.length ||
          !image.subarray(offset, offset + bytes.replacement.length).equals(bytes.replacement)) return;
      length += offset - cursor + bytes.original.length;
      if (length > LIMIT) return;
      spans.push({ offset, bytes });
      cursor = offset + bytes.replacement.length;
    }
    length += image.length - cursor;
    if (length > LIMIT) return;
    const previous = Buffer.allocUnsafe(length);
    let read = 0, write = 0;
    for (const { offset, bytes } of spans) {
      write += image.copy(previous, write, read, offset);
      write += bytes.original.copy(previous, write);
      read = offset + bytes.replacement.length;
    }
    image.copy(previous, write, read);
    image = previous;
    end = start;
  }
  if (createHash("sha256").update(image).digest("hex") === digest) return decoder.decode(image);
}

// Only fixed descriptions may enter model context, never a server-provided
// reason, file path, digest or arbitrary transaction string.
function exclusion(reason: unknown): string {
  switch (reason) {
    case "eol_normalized": return "line endings were normalized without reversible evidence";
    case "whole_file": return "whole-file operations have no replacement evidence";
    case "non_regular_file": return "not a regular file";
    case "missing_replacements": return "missing replacement evidence";
    case "replacement_limit": return "replacement limit exceeded";
    default: return "incomplete replacement evidence";
  }
}

function batchNotice(skipped: Set<string>, status: unknown, transaction: string): string | undefined {
  const unresolved = status === "pending" || status === "failed" || status === "untracked";
  if (!skipped.size && !unresolved) return;
  const draft = skipped.size
    ? `Some files were not added to the selective draft: ${[...skipped].join("; ")}. Review those edits manually.`
    : "Selective commit evidence verified.";
  const graph = unresolved || status === "fresh" ? `Graph publication: ${status} at acknowledgement.` : "Graph publication is separate.";
  const id = /^[\w.-]{1,200}$/.test(transaction) ? transaction : "<transaction_id>";
  const check = status === "fresh" ? "" : ` Check graph status with \`change(operation:"receipt", options:{transaction_id:"${id}"})\`.`;
  return `Gortex: disk write committed. ${draft} ${graph}${check}`;
}

interface Invocation { dir: string; cwd: string; actor: string; parent?: string; view?: Record<string, unknown>; transaction?: unknown; tool: string; version: EvidenceVersion }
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
      !object(schema) || !object(schema.properties) || !object(schema.properties.commit_evidence)) return;
    const versions = schema.properties.commit_evidence.enum;
    if (!Array.isArray(versions)) return;
    const version = args.commit_evidence === undefined ? (versions.includes("v2") ? "v2" : "v1") : args.commit_evidence;
    if ((version !== "v1" && version !== "v2") || !versions.includes(version)) return;
    const dir = ctx.sessionManager.getArtifactsDir();
    if (!dir || !ctx.agent.id || !(await this.trusted(ctx.cwd, bin).catch(() => false))) return;
    // Approval refusals need not produce a result event. Bound abandoned correlations; evicted calls fail closed.
    if (this.pending.size >= 256) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(callKey(id, ctx), { dir, cwd: ctx.cwd, actor: ctx.agent.id, parent: ctx.agent.parentId,
      view: object(args.view) ? args.view : undefined, transaction: legacy ? args.transaction_id : opts?.transaction_id, tool: tool.name, version });
    return { input: { ...args, commit_evidence: version } };
  }

  async result(event: ToolResultEvent, ctx: ExtensionContext): Promise<ToolResultEventResult | undefined> {
    const details = event.details;
    if (!object(details) || !object(details.mcpMeta) || !(META in details.mcpMeta)) {
      if (this.pending.size && this.pending.delete(callKey(event.toolCallId, ctx)) && !event.isError) {
        return { additionalContext: "Gortex: no new committed interval was supplied for the selective draft. This does not indicate graph status." };
      }
      return;
    }
    // Consume the evidence without retaining it in the transcript.
    const proof = details.mcpMeta[META];
    delete details.mcpMeta[META];
    const key = callKey(event.toolCallId, ctx);
    const call = this.pending.get(key);
    this.pending.delete(key);
    const input = event.input;
    const edits = object(input) ? (details.mcpToolName === "edit" ? input.changes : input.edits) : undefined;
    if (!call || call.tool !== event.toolName || event.isError || details.serverName !== "gortex" || details.provider !== "native" ||
      (details.mcpToolName !== "edit" && details.mcpToolName !== "batch_edit") || !object(proof) || proof.version !== call.version ||
      proof.disk_status !== "committed" || typeof proof.transaction_id !== "string" || !proof.transaction_id ||
      (call.transaction !== undefined && call.transaction !== proof.transaction_id) || !Array.isArray(proof.files) || !Array.isArray(edits)) {
      return { details, additionalContext: "Gortex: unverified batch receipt; edits were not added to the selective draft." };
    }
    const status = proof.graph_status ?? (object(details.structuredContent) ? details.structuredContent.graph_status : undefined);
    try {
      const skipped = await this.record(call, proof, proof.files, edits);
      const additionalContext = batchNotice(skipped, status, proof.transaction_id);
      return additionalContext ? { details, additionalContext } : { details };
    } catch {
      return { details, additionalContext: "Gortex: disk write committed, but selective draft recording could not be verified. Review the draft manually; graph publication is separate." };
    }
  }

  private async record(call: Invocation, proof: Record<string, unknown>, files: unknown[], edits: unknown[]): Promise<Set<string>> {
    const root = await evidenceRoot(call.cwd, call.view, proof);
    if (!root) return new Set(["checkout identity mismatch"]);
    // Resolve the running host's journal, only on versions that supply selective commits.
    const { ChangeJournal } = await import("@oh-my-pi/pi-coding-agent/commit/selective/journal");
    const journal = ChangeJournal.at(call.dir);
    const seen = new Set<string>();
    const budget = { replacements: MAX_REPLACEMENTS, maskBytes: MAX_MASK_BYTES };
    const skipped = new Set<string>();
    for (const item of files) {
      if (!object(item) || typeof item.path !== "string" || !path.isAbsolute(item.path) || !within(root, item.path) ||
        within(journal.dir, item.path) || path.relative(root, item.path).split(path.sep).some(p => p.toLowerCase() === ".git")) {
        skipped.add("unverified file path");
        continue;
      }
      const file = path.normalize(item.path);
      if (seen.has(file)) { skipped.add("duplicate file evidence"); continue; }
      seen.add(file);
      if (item.reason !== undefined || typeof item.before_sha256 !== "string" || typeof item.after_sha256 !== "string" ||
        !Array.isArray(item.replacements) || !item.replacements.length || item.replacements.length > budget.replacements) {
        skipped.add(exclusion(item.reason));
        continue;
      }
      budget.replacements -= item.replacements.length;
      const parent = path.dirname(file);
      const real = await realpath(parent).catch(() => undefined);
      if (!real || path.relative(real, parent) !== "") { skipped.add("unverified file path"); continue; }
      const image = await afterImage(file, item.after_sha256).catch(() => undefined);
      if (!image) { skipped.add("disk image missing, changed or unverifiable"); continue; }
      try {
        const before = reconstruct(image, item.replacements, edits, item.before_sha256, call.version, budget);
        if (before === undefined) { skipped.add("replacement bytes or original digest could not be verified"); continue; }
        journal.recordChange({ agent: call.actor, parent: call.parent, tool: "edit.batch", path: file, before, after: decoder.decode(image) });
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        skipped.add("invalid text snapshot");
      }
    }
    await journal.flush();
    return skipped;
  }
}
