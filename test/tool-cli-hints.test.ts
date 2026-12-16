import { describe, expect, test } from "bun:test";
import type { ToolInfo } from "@oh-my-pi/pi-coding-agent";
import {
  appendShellCliHint,
  formatShellCliBriefing,
  formatShellCliErrorHint,
  inspectToolCliSchema,
} from "../src/tool-cli-hints.ts";

const targetSchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  maxProperties: 1,
  properties: {
    artifact: { type: "string" },
    file: { type: "string" },
    query: { type: "string" },
    repo: { type: "string" },
    symbol: { type: "string" },
    symbols: { type: "array", items: { type: "string" } },
  },
};

const freeObject = { type: "object", properties: {}, additionalProperties: true };

const readTool = {
  name: "mcp__gortex_read",
  mcpServerName: "gortex",
  mcpToolName: "read",
  parameters: {
    type: "object",
    properties: {
      operation: { type: "string", enum: ["artifact", "editing_context", "file", "history", "source", "summary", "symbols"] },
      target: targetSchema,
      context: freeObject,
      options: {
        type: "object",
        additionalProperties: true,
        properties: {
          new_user_task: { type: "boolean" },
        },
      },
      output: freeObject,
      view: { type: "object" },
    },
  },
} as unknown as ToolInfo;

const editTool = {
  name: "mcp__gortex_edit",
  mcpServerName: "gortex",
  mcpToolName: "edit",
  parameters: {
    type: "object",
    properties: {
      operation: { type: "string" },
      target: targetSchema,
      dry_run: { type: "boolean" },
      guard: freeObject,
      options: freeObject,
      output: freeObject,
      view: { type: "object" },
    },
  },
} as unknown as ToolInfo;

const changeTool = {
  name: "mcp__gortex_change",
  mcpServerName: "gortex",
  mcpToolName: "change",
  parameters: {
    type: "object",
    properties: {
      operation: { type: "string" },
      target: targetSchema,
      source: freeObject,
      options: freeObject,
      output: freeObject,
      view: { type: "object" },
    },
  },
} as unknown as ToolInfo;

const exploreTool = {
  name: "mcp__gortex_explore",
  mcpServerName: "gortex",
  mcpToolName: "explore",
  parameters: {
    type: "object",
    properties: {
      operation: { type: "string" },
      task: { type: "string" },
      options: freeObject,
      output: freeObject,
      view: { type: "object" },
    },
  },
} as unknown as ToolInfo;

describe("tool-cli-hints", () => {
  test("inspectToolCliSchema classifies dotted containers, open containers, free-form objects, and boolean leaves", () => {
    const info = inspectToolCliSchema(readTool.parameters);
    expect(info).toBeDefined();
    expect(info!.dottedContainers).toEqual([
      {
        field: "options",
        flag: "options",
        leaves: ["options.new-user-task"],
        open: true,
      },
      {
        field: "target",
        flag: "target",
        leaves: ["target.artifact", "target.file", "target.query", "target.repo", "target.symbol", "target.symbols"],
        open: false,
      },
    ]);
    expect(info!.jsonObjects.map((o) => o.flag)).toEqual(["context", "output", "view"]);
    expect(info!.booleanLeaves.has("options.new-user-task")).toBe(true);
    expect(info!.booleanLeaves.has("target.file")).toBe(false);
  });

  test("formatShellCliBriefing groups shared dotted containers and omits contradictory free-form examples", () => {
    const note = formatShellCliBriefing([readTool, editTool, changeTool, exploreTool]);
    expect(note).toContain("[Gortex OMP shell CLI]");
    expect(note).toContain("--json '{...}'");
    expect(note).toContain("`mcp__gortex_change`/`mcp__gortex_edit`/`mcp__gortex_read` `target`");
    expect(note).toContain("`--target.file`");
    expect(note).toContain("`--target.symbol`");
    expect(note).toContain("`mcp__gortex_read` `options` (`--options.new-user-task` only; other `options` keys require `--json`)");
    expect(note).toContain("`--output '{...}'`");
    expect(note).toContain("`--context '{...}'`");
    expect(note).toContain("`--source '{...}'`");
    expect(note).toContain("`--guard '{...}'`");
    expect(note).not.toContain("`--options '{...}'`");
  });

  test("formatShellCliBriefing returns empty string when no active tool has dotted containers", () => {
    const mockWithoutSchema = { name: "mcp__gortex_read", mcpServerName: "gortex", mcpToolName: "read" } as ToolInfo;
    expect(formatShellCliBriefing([exploreTool])).toBe("");
    expect(formatShellCliBriefing([mockWithoutSchema])).toBe("");
    expect(formatShellCliBriefing([])).toBe("");
  });

  test("appendShellCliHint appends once only when message uses object-literal container syntax", () => {
    const denyReason =
      "Blocked: foo.go is indexed.\n" +
      '  - `read(operation:"editing_context", target:{file:"foo.go"})` — full editing context';
    const withHint = appendShellCliHint(denyReason, [readTool]);
    expect(withHint).toContain("OMP shell CLI: use dotted flags (e.g. `--target.file <value>`) or `--json '{...}'`");
    expect(withHint).toContain("`--target '{...}'` is rejected.");
    // Idempotent when called again.
    expect(appendShellCliHint(withHint, [readTool])).toBe(withHint);

    // Boolean-only container example omits `<value>`, and multiple containers use plural grammar.
    const optionsOnly = appendShellCliHint('Pass `options:{new_user_task:true}`.', [readTool]);
    expect(optionsOnly).toContain("e.g. `--options.new-user-task`");
    expect(optionsOnly).not.toContain("--options.new-user-task <value>");
    expect(optionsOnly).toContain("`--options '{...}'` is rejected.");

    const bothContainers = appendShellCliHint(
      'Call `read(operation:"file", target:{file:"a.go"}, options:{new_user_task:true})`.',
      [readTool],
    );
    expect(bothContainers).toContain("`--options '{...}'` / `--target '{...}'` are rejected.");

    // Plain prose without object-literal syntax stays untouched.
    expect(appendShellCliHint("use graph read", [readTool])).toBe("use graph read");
  });

  test("formatShellCliErrorHint recovers from parent, dotted-on-free-form, open-container, and underscore flags", () => {
    const byName = new Map<string, ToolInfo>([
      [readTool.name, readTool],
      [editTool.name, editTool],
    ]);
    const resolve = (cmd: string) => byName.get(cmd);

    const parentTarget = formatShellCliErrorHint(
      "mcp__gortex_read: unknown flag `--target`\nmcp__gortex_read: run `mcp__gortex_read --help`\n",
      resolve,
    );
    expect(parentTarget).toContain("`mcp__gortex_read` has no `--target` flag");
    expect(parentTarget).toContain("`--target.file`");
    expect(parentTarget).toContain("`--json '{...}'`");

    const inlineTarget = formatShellCliErrorHint(
      'mcp__gortex_read: unknown flag `--target={"file":"a.go"}`\nmcp__gortex_read: run `mcp__gortex_read --help`\n',
      resolve,
    );
    expect(inlineTarget).toBe(parentTarget);

    const parentOptions = formatShellCliErrorHint(
      "mcp__gortex_read: unknown flag `--options`\nmcp__gortex_read: run `mcp__gortex_read --help`\n",
      resolve,
    );
    expect(parentOptions).toContain("`mcp__gortex_read` has no `--options` flag");
    expect(parentOptions).toContain("`--options.new-user-task`");
    expect(parentOptions).toContain("other `options` keys require `--json`");

    const undeclaredOption = formatShellCliErrorHint(
      "mcp__gortex_read: unknown flag `--options.max-tokens`\nmcp__gortex_read: run `mcp__gortex_read --help`\n",
      resolve,
    );
    expect(undeclaredOption).toContain("`mcp__gortex_read` `options` only exposes `--options.new-user-task`");
    expect(undeclaredOption).toContain("pass other `options` keys via `--json '{...}'`");

    const dottedOutput = formatShellCliErrorHint(
      "mcp__gortex_read: unknown flag `--output.format`\nmcp__gortex_read: run `mcp__gortex_read --help`\n",
      resolve,
    );
    expect(dottedOutput).toContain("`mcp__gortex_read` `--output` takes a JSON object string");
    expect(dottedOutput).toContain("not dotted flags");

    const underscoreFlag = formatShellCliErrorHint(
      "mcp__gortex_read: unknown flag `--options.new_user_task`\n",
      resolve,
    );
    expect(underscoreFlag).toContain("use `--options.new-user-task` or `--json '{...}'`");

    const negativeBoolUnderscore = formatShellCliErrorHint(
      "mcp__gortex_edit: unknown flag `--no-dry_run`\n",
      resolve,
    );
    expect(negativeBoolUnderscore).toContain("use `--no-dry-run` or `--json '{...}'`");

    // Non-boolean negative underscore flag must not suggest an invalid `--no-...` flag.
    const negativeNonBool = formatShellCliErrorHint(
      "mcp__gortex_read: unknown flag `--no-target.file`\n",
      resolve,
    );
    expect(negativeNonBool).not.toContain("use `--no-target.file`");

    // Unrecognized / foreign tool produces no hint.
    expect(formatShellCliErrorHint("mcp__other_read: unknown flag `--target`\n", resolve)).toBe("");
  });
});
