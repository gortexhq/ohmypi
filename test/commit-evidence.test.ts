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
const key = "io.github.zzet.gortex/commit-evidence";
const sum = (s: string) => createHash("sha256").update(s).digest("hex");
const tool = { name: "mcp__gortex_edit", mcpServerName: "gortex", mcpToolName: "edit", sourceInfo: { source: "mcp" }, parameters: { properties: { commit_evidence: { enum: ["v1"] } } } } as unknown as ToolInfo;
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gortex-plugin-evidence-")));
  roots.push(root);
  const dir = join(root, "journal");
  await mkdir(dir);
  const ctx = { cwd: root, agent: { id: "Editor", parentId: "Main" }, sessionManager: { getSessionId: () => "test", getArtifactsDir: () => dir } } as unknown as ExtensionContext;
  const file = join(root, "file.rs"), before = "user edit\nold\n", after = "user edit\nnew\n";
  await writeFile(file, after);
  const entry = { path: file, before, before_sha256: sum(before), after_sha256: sum(after) };
  const proof = { version: "v1", disk_status: "committed", checkout_id: "target", checkout_root: root, transaction_id: "tx", files: [entry] };
  const args = { operation: "batch", options: { transaction_id: "tx" }, changes: [{ op: "edit_file", path: "file.rs", old_string: "old", new_string: "new" }], view: { kind: "worktree", checkout_id: "target" } };
  function result(payload: unknown = proof, error = false) {
    return { type: "tool_result", toolCallId: "call", toolName: tool.name, input: { ...args, commit_evidence: "v1" }, isError: error,
      content: [{ type: "text", text: "transaction receipt" }], details: { provider: "native", serverName: "gortex", mcpToolName: "edit", mcpMeta: { [key]: payload, keep: 7 } } } as unknown as ToolResultEvent;
  }
  return { ctx, root, args, result, entry, proof, file, journal: ChangeJournal.at(dir) };
}

test("one committed interval is journaled for the invoking agent; private preimages never remain in results", async () => {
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
    { files: [{ ...f.entry, before: null }] }, { files: [{ ...f.entry, before: "another writer" }] },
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
