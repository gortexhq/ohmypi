import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ToolInfo, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { BatchAttribution } from "../src/commit-evidence.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const key = "gortex/commit_evidence";
const sum = (s: string) => createHash("sha256").update(s).digest("hex");
const tool = { name: "mcp__gortex_edit", mcpServerName: "gortex", mcpToolName: "edit", sourceInfo: { source: "mcp" }, parameters: { properties: { commit_evidence: { enum: ["v1"] } } } } as unknown as ToolInfo;
const v2Tool = { ...tool, parameters: { properties: { commit_evidence: { enum: ["v1", "v2"] } } } } as unknown as ToolInfo;
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gortex-plugin-evidence-")));
  roots.push(root);
  const dir = join(root, "journal");
  await mkdir(dir);
  const ctx = { cwd: root, agent: { id: "Editor", parentId: "Main" }, sessionManager: { getSessionId: () => "test", getArtifactsDir: () => dir } } as unknown as ExtensionContext;
  const file = join(root, "file.rs"), before = "user edit\nold\n", after = "user edit\nnew\n";
  await writeFile(file, after);
  const entry = { path: file, replacements: [{ edit_index: 0, offset: 10, inserted_bytes: 3 }], before_sha256: sum(before), after_sha256: sum(after) };
  const proof = { version: "v1", disk_status: "committed", checkout_id: "target", checkout_root: root, transaction_id: "tx", files: [entry] };
  const args = { operation: "batch", options: { transaction_id: "tx" }, changes: [{ op: "edit_file", path: "file.rs", old_string: "old", new_string: "new" }], view: { kind: "worktree", checkout_id: "target" } };
  function result(payload: unknown = proof, error = false) {
    return { type: "tool_result", toolCallId: "call", toolName: tool.name, input: { ...args, commit_evidence: "v1" }, isError: error,
      content: [{ type: "text", text: "transaction receipt" }], details: { provider: "native", serverName: "gortex", mcpToolName: "edit", mcpMeta: { [key]: payload, keep: 7 } } } as unknown as ToolResultEvent;
  }
  return { ctx, root, args, result, entry, proof, file, journal: ChangeJournal.at(dir) };
}

test("one committed interval is journaled for the invoking agent without a server preimage", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  expect(await integration.request("call", tool, f.args, f.ctx, "gortex")).toEqual({ input: { ...f.args, commit_evidence: "v1" } });
  const event = f.result();
  const filtered = await integration.result(event, f.ctx);
  expect(filtered?.details).toMatchObject({ mcpMeta: { keep: 7 } });
  expect(JSON.stringify([event, filtered])).not.toContain("user edit");
  await integration.result(f.result(), f.ctx);
  await integration.request("call", tool, f.args, f.ctx, "gortex");
  const replay = f.result();
  replay.details = {};
  expect((await integration.result(replay, f.ctx))?.additionalContext).toContain("no new committed interval");
  expect(await f.journal.read()).toMatchObject([{ agent: "Editor", parent: "Main", path: f.file, edit: [[1, 1, ["new"]]] }]);
});

test("reverses execution order and byte offsets across CRLF, multibyte text, replace_all and deletion", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  const before = "π\r\nx:x\r\nother\r\n", after = "π\r\n猫:猫\r\ntail\r\n";
  await writeFile(f.file, after);
  const edits = [
    { path: "file.rs", old_string: "x", new_string: "猫", replace_all: true },
    { op: "edit_symbol", id: "file.rs::f", old_source: "other", new_source: "tail!" },
    { op: "edit_file", path: "file.rs", old_string: "!", new_string: "" },
  ];
  const replacements = [
    { edit_index: 1, offset: 9, inserted_bytes: 5 },
    { edit_index: 0, offset: 4, inserted_bytes: 3 },
    { edit_index: 0, offset: 8, inserted_bytes: 3 },
    { edit_index: 2, offset: 17, inserted_bytes: 0 },
  ];
  const args = { ...f.args, changes: edits };
  await integration.request("call", tool, args, f.ctx, "gortex");
  const event = f.result({ ...f.proof, files: [
    { path: f.file, before_sha256: sum(before), after_sha256: sum(after), replacements },
    { path: join(f.root, "normalized.rs"), reason: "eol_normalized", before_sha256: sum("a"), after_sha256: sum("b") },
  ] });
  event.input = args;
  const notice = (await integration.result(event, f.ctx))?.additionalContext;
  expect(notice).toContain("line endings were normalized");
  expect(notice).toContain("Graph publication is separate");
  const records = await f.journal.read();
  expect(await f.journal.snapshots(records)).toEqual([{ agent: "Editor", before, after }]);
});

test("v2 reverses replace_all with per-match EOLs, UTF-8 byte offsets and a pending graph", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  const before = "π:a\r\nb\r\nc\r\nd|a\nb\nc\nd|a\r\nb\nc\r\nd";
  const after = "π:猫\r\nX|猫\nX|猫\r\nX";
  await writeFile(f.file, after);
  const args = { ...f.args, changes: [
    { ...f.args.changes[0], old_string: "a\r\nb\nc\nd", new_string: "猫\nX", replace_all: true },
  ] };
  const request = await integration.request("call", v2Tool, args, f.ctx, "gortex");
  expect(request?.input?.commit_evidence).toBe("v2");
  const event = f.result({ ...f.proof, version: "v2", graph_status: "pending", files: [
    { path: f.file, before_sha256: sum(before), after_sha256: sum(after), replacements: [
      { edit_index: 0, offset: 3, inserted_bytes: 6, eol: "crlf" },
      { edit_index: 0, offset: 10, inserted_bytes: 5, eol: "lf" },
      { edit_index: 0, offset: 16, inserted_bytes: 6, eol: "mixed", crlf_mask: "BQ==" },
    ] },
  ] });
  event.input = request!.input!;
  const result = await integration.result(event, f.ctx);
  expect(result?.additionalContext).toContain("Graph publication: pending");
  expect(result?.additionalContext).toContain('options:{transaction_id:"tx"}');
  expect(result?.additionalContext).not.toContain("not added");
  expect(JSON.stringify(result)).not.toContain("crlf_mask");
  expect(await f.journal.snapshots(await f.journal.read())).toEqual([{ agent: "Editor", before, after }]);
});

test("v2 restores a mixed symbol with a tie, an exact follow-up and a normalized deletion", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  const before = "head\nx\r\ny\nz\nold\r\nend", after = "head\nu\nV\n";
  await writeFile(f.file, after);
  const args = { ...f.args, changes: [
    { op: "edit_symbol", id: "file.rs::f", old_source: "x\ny\nz", new_source: "u\r\nv" },
    { ...f.args.changes[0], old_string: "v", new_string: "V" },
    { ...f.args.changes[0], old_string: "old\nend", new_string: "" },
  ] };
  const request = await integration.request("call", v2Tool, args, f.ctx, "gortex");
  const event = f.result({ ...f.proof, version: "v2", graph_status: "fresh", files: [
    { path: f.file, before_sha256: sum(before), after_sha256: sum(after), replacements: [
      { edit_index: 0, offset: 5, inserted_bytes: 3, eol: "mixed", crlf_mask: "AQ==" },
      { edit_index: 1, offset: 7, inserted_bytes: 1 },
      { edit_index: 2, offset: 9, inserted_bytes: 0, eol: "crlf" },
    ] },
  ] });
  event.input = request!.input!;
  expect((await integration.result(event, f.ctx))?.additionalContext).toBeUndefined();
  expect(await f.journal.snapshots(await f.journal.read())).toEqual([{ agent: "Editor", before, after }]);
});

test("malformed EOL proofs and a server downgrade cannot attribute a normalized match", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  const before = "x\r\ny\nz", after = "u\nv";
  await writeFile(f.file, after);
  const args = { ...f.args, changes: [{ ...f.args.changes[0], old_string: "x\ny\nz", new_string: "u\nv" }] };
  for (const fields of [
    { eol: "mixed" }, { eol: "mixed", crlf_mask: "AQ" }, { eol: "mixed", crlf_mask: "gQ==" },
    { eol: "mixed", crlf_mask: "AQA=" }, { eol: "mixed", crlf_mask: "Ag==" },
    { eol: "mixed", crlf_mask: Buffer.alloc(65537).toString("base64") },
    { eol: "lf", crlf_mask: "AQ==" }, { eol: "other" }, { crlf_mask: "AQ==" },
    { eol: "mixed", crlf_mask: "AQ==", inserted_bytes: 2 },
  ]) {
    const request = await integration.request("call", v2Tool, args, f.ctx, "gortex");
    const event = f.result({ ...f.proof, version: "v2", files: [
      { path: f.file, before_sha256: sum(before), after_sha256: sum(after),
        replacements: [{ edit_index: 0, offset: 0, inserted_bytes: 3, ...fields }] },
    ] });
    event.input = request!.input!;
    expect((await integration.result(event, f.ctx))?.additionalContext).toContain("not added");
  }
  await writeFile(f.file, "user edit\nnew\n");
  await integration.request("call", v2Tool, f.args, f.ctx, "gortex");
  expect((await integration.result(f.result(), f.ctx))?.additionalContext).toContain("unverified batch");
  expect(await f.journal.read()).toEqual([]);
});

test("v1 exclusions describe the draft separately from publication and never echo arbitrary metadata", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  const explicit = await integration.request("call", v2Tool, { ...f.args, commit_evidence: "v1" }, f.ctx, "gortex");
  expect(explicit?.input?.commit_evidence).toBe("v1");
  const event = f.result({ ...f.proof, files: [
    { ...f.entry, reason: "eol_normalized" },
    { path: join(f.root, "not-in-output"), reason: "untrusted-reason" },
    { path: join(f.root, "moved"), reason: "whole_file" },
  ] });
  Object.assign(event.details as object, { structuredContent: { graph_status: "fresh" } });
  const result = await integration.result(event, f.ctx);
  expect(result?.additionalContext).toContain("not added");
  expect(result?.additionalContext).toContain("line endings were normalized");
  expect(result?.additionalContext).toContain("whole-file");
  expect(result?.additionalContext).toContain("Graph publication: fresh");
  expect(JSON.stringify(result)).not.toMatch(/untrusted-reason|not-in-output|before_sha256/);
  expect(await f.journal.read()).toEqual([]);
  expect(await integration.request("call", tool, { ...f.args, commit_evidence: "v2" }, f.ctx, "gortex")).toBeUndefined();
});

test("rejects mismatched request bytes even if substituting the old text would reproduce the before digest", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  const args = { ...f.args, changes: [{ ...f.args.changes[0], new_string: "bad" }] };
  await integration.request("call", tool, args, f.ctx, "gortex");
  const event = f.result();
  event.input = args;
  expect((await integration.result(event, f.ctx))?.additionalContext).toContain("not added");
  expect(await f.journal.read()).toEqual([]);
});

test("older, foreign, untrusted, preview and status calls never opt in", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  expect(await integration.request("call", { ...tool, parameters: {} } as ToolInfo, f.args, f.ctx, "gortex")).toBeUndefined();
  expect(await integration.request("call", { ...tool, mcpServerName: "foreign" }, f.args, f.ctx, "gortex")).toBeUndefined();
  expect(await new BatchAttribution(async () => false).request("call", tool, f.args, f.ctx, "gortex")).toBeUndefined();
  for (const extra of [{ dry_run: true }, { options: { status_only: true } }, { changes: [] }]) {
    expect(await integration.request("call", tool, { ...f.args, ...extra }, f.ctx, "gortex")).toBeUndefined();
  }
  await integration.result(f.result(), f.ctx);
  expect(await f.journal.read()).toEqual([]);
});

test("wrong identities, absent or mismatched images, rollback and out-of-scope paths fail closed", async () => {
  const f = await fixture(), integration = new BatchAttribution(async () => true);
  for (const change of [{ version: "v2" }, { disk_status: "rolled_back" }, { checkout_id: "elsewhere" }, { transaction_id: "replay" },
    { files: [{ ...f.entry, before_sha256: sum("another writer") }] }, { files: [{ ...f.entry, reason: "eol_normalized" }] },
    { files: [{ ...f.entry, replacements: [] }] }, { files: [{ ...f.entry, replacements: [{ edit_index: 2, offset: 10, inserted_bytes: 3 }] }] },
    { files: [{ ...f.entry, replacements: [{ edit_index: 0, offset: 9, inserted_bytes: 3 }] }] },
    { files: [{ ...f.entry, replacements: [{ edit_index: 0, offset: 10, inserted_bytes: 2 }] }] },
    { files: [{ ...f.entry, after_sha256: f.entry.before_sha256 }] }, { files: [{ ...f.entry, path: join(f.root, "missing.rs") }] },
    { files: [{ ...f.entry, path: join(f.root, "..", "unrelated.rs") }] }]) {
    await integration.request("call", tool, f.args, f.ctx, "gortex");
    const event = f.result({ ...f.proof, ...change });
    expect((await integration.result(event, f.ctx))?.additionalContext).toContain("not added");
    expect(JSON.stringify(event.details)).not.toContain("before_sha256");
  }
  await integration.request("call", tool, f.args, f.ctx, "gortex");
  await integration.result(f.result(f.proof, true), f.ctx);
  expect(await f.journal.read()).toEqual([]);
});
