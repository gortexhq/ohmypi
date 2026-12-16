// Schema-derived guidance for OMP's embedded-shell tool CLI (`tool-cli.ts`).
//
// When OMP mounts discoverable MCP tools as shell commands inside `bash`, its
// flag parser flattens any object parameter that declares nested `properties`
// into dotted, hyphenated leaf flags (`--target.file`, `--options.new-user-task`)
// and rejects parent `--target '{...}'` / `--options '{...}'` flags — even when
// `additionalProperties: true`. Object parameters without declared `properties`
// instead accept a JSON object string (`--output '{...}'`), and every command
// accepts `--json '{...}'` with the full MCP argument object.
//
// Gortex's own instructions and hooks speak MCP object syntax (`target:{file:...}`),
// so this module derives concise, live-schema-accurate OMP shell hints to avoid
// an `unknown flag` / `--help` discovery round trip.

import type { ToolInfo } from "@oh-my-pi/pi-coding-agent";

const BRIEFING_MARKER = "[Gortex OMP shell CLI]";
const INLINE_REMINDER_MARKER = "OMP shell CLI:";
const MAX_SCHEMA_DEPTH = 6;
const MAX_SHOWN_LEAVES = 6;
const MAX_SHOWN_JSON_FLAGS = 5;
const FREE_FORM_PRIORITY = ["output", "context", "source", "guard", "view", "arguments"];

/** Matches OMP `tool-cli.ts` usage errors: `<cmd>: unknown flag \`--<flag>[=<val>]\``. */
const UNKNOWN_FLAG_RE = /(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_.-]*): unknown flag `--([A-Za-z0-9_.-]+)(?:=[^`]*)?`/g;

interface DottedContainer {
  /** Schema property name (e.g. `target`, `options`). */
  field: string;
  /** Hyphenated CLI flag segment (e.g. `target`, `options`). */
  flag: string;
  /** Sorted leaf flag names without leading `--` (e.g. `target.file`, `options.new-user-task`). */
  leaves: string[];
  /** True when the schema also allows undeclared keys (`additionalProperties: true`), which require `--json`. */
  open: boolean;
}

interface JsonObjectParam {
  field: string;
  flag: string;
}

export interface ToolCliSchemaInfo {
  dottedContainers: DottedContainer[];
  jsonObjects: JsonObjectParam[];
  allLeaves: Set<string>;
  booleanLeaves: Set<string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaType(schema: Record<string, unknown>): string | undefined {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) {
    return schema.type.find((entry): entry is string => typeof entry === "string" && entry !== "null");
  }
  return undefined;
}

function hasNamedProperties(schema: Record<string, unknown>): boolean {
  if (!isPlainObject(schema.properties)) return false;
  for (const key in schema.properties) {
    if (Object.hasOwn(schema.properties, key)) return true;
  }
  return false;
}

function toFlagName(segments: readonly string[]): string {
  return segments.map((segment) => segment.replaceAll("_", "-")).join(".");
}

function isBooleanLeaf(schema: Record<string, unknown>): boolean {
  return schemaType(schema) === "boolean" && !Array.isArray(schema.enum);
}

function collectLeaves(
  schema: Record<string, unknown>,
  prefix: string[],
  out: string[],
  booleanLeaves: Set<string>,
  depth: number,
): void {
  if (depth > MAX_SCHEMA_DEPTH || !isPlainObject(schema.properties)) return;
  for (const name of Object.keys(schema.properties).sort()) {
    if (prefix.length === 0 && (name === "help" || name === "json")) continue;
    const child = schema.properties[name];
    if (!isPlainObject(child)) continue;
    prefix.push(name);
    if (hasNamedProperties(child)) {
      collectLeaves(child, prefix, out, booleanLeaves, depth + 1);
    } else {
      const leafFlag = toFlagName(prefix);
      out.push(leafFlag);
      if (isBooleanLeaf(child)) booleanLeaves.add(leafFlag);
    }
    prefix.pop();
  }
}

/**
 * Mirrors OMP `tool-cli.ts` leaf collection for one live tool schema so hints
 * stay aligned with whatever compact/legacy surface the daemon actually serves.
 */
export function inspectToolCliSchema(schema: unknown): ToolCliSchemaInfo | undefined {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return undefined;

  const dottedContainers: DottedContainer[] = [];
  const jsonObjects: JsonObjectParam[] = [];
  const allLeaves = new Set<string>();
  const booleanLeaves = new Set<string>();

  for (const name of Object.keys(schema.properties).sort()) {
    if (name === "help" || name === "json") continue;
    const prop = schema.properties[name];
    if (!isPlainObject(prop)) continue;
    const flag = toFlagName([name]);
    if (hasNamedProperties(prop)) {
      const leaves: string[] = [];
      collectLeaves(prop, [name], leaves, booleanLeaves, 1);
      if (leaves.length === 0) continue;
      for (const leaf of leaves) allLeaves.add(leaf);
      dottedContainers.push({
        field: name,
        flag,
        leaves,
        open: prop.additionalProperties === true,
      });
    } else {
      allLeaves.add(flag);
      if (isBooleanLeaf(prop)) booleanLeaves.add(flag);
      if (schemaType(prop) === "object") {
        jsonObjects.push({ field: name, flag });
      }
    }
  }

  return { dottedContainers, jsonObjects, allLeaves, booleanLeaves };
}

function formatFlagList(leaves: readonly string[], max = MAX_SHOWN_LEAVES): string {
  const shown = leaves.slice(0, max).map((leaf) => `\`--${leaf}\``);
  return leaves.length > max ? `${shown.join(", ")}, …` : shown.join(", ");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function preferredExampleLeaf(containers: readonly DottedContainer[]): string | undefined {
  for (const container of containers) {
    const fileLeaf = container.leaves.find((leaf) => leaf.endsWith(".file"));
    if (fileLeaf) return fileLeaf;
  }
  return containers[0]?.leaves[0];
}

function compareFreeFormFlag(left: string, right: string): number {
  const leftRank = FREE_FORM_PRIORITY.indexOf(left);
  const rightRank = FREE_FORM_PRIORITY.indexOf(right);
  if (leftRank !== -1 || rightRank !== -1) {
    return (leftRank === -1 ? Number.MAX_SAFE_INTEGER : leftRank) -
      (rightRank === -1 ? Number.MAX_SAFE_INTEGER : rightRank);
  }
  return left.localeCompare(right);
}

/**
 * Formats a concise OMP shell-CLI flag note for the session briefing from the
 * currently active Gortex MCP tool schemas. Returns `""` when no active Gortex
 * tool declares nested object properties (e.g. legacy flat tools or mocks
 * without schemas).
 */
export function formatShellCliBriefing(tools: readonly ToolInfo[]): string {
  interface ContainerGroup {
    field: string;
    flag: string;
    leaves: string[];
    open: boolean;
    toolNames: string[];
  }

  const groups = new Map<string, ContainerGroup>();
  const dottedFlags = new Set<string>();
  const freeFormFlags = new Set<string>();

  for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    const info = inspectToolCliSchema(tool.parameters);
    if (!info) continue;
    for (const container of info.dottedContainers) {
      dottedFlags.add(container.flag);
      const key = `${container.field}\0${container.open ? "1" : "0"}\0${container.leaves.join("\0")}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          field: container.field,
          flag: container.flag,
          leaves: container.leaves,
          open: container.open,
          toolNames: [],
        };
        groups.set(key, group);
      }
      group.toolNames.push(tool.name);
    }
    for (const obj of info.jsonObjects) {
      freeFormFlags.add(obj.flag);
    }
  }

  if (groups.size === 0) return "";

  const dottedClauses = [...groups.values()].map((group) => {
    const owners = group.toolNames.map((name) => `\`${name}\``).join("/");
    const leaves = formatFlagList(group.leaves);
    const detail = group.open
      ? `${leaves} only; other \`${group.field}\` keys require \`--json\``
      : leaves;
    return `${owners} \`${group.field}\` (${detail})`;
  });

  // Prefer flags that are free-form everywhere so the examples never contradict
  // a dotted container flag listed on the line above.
  const pureFreeForm = [...freeFormFlags].filter((flag) => !dottedFlags.has(flag)).sort(compareFreeFormFlag);
  const lines = [
    `${BRIEFING_MARKER} \`name(...)\` shows MCP arguments, not shell syntax. For tools listed under MCP Tool Commands, use \`bash\` with \`--json '{...}'\` for the full argument object, or use OMP's schema-derived flags:`,
    `- Dotted flags only (parent \`--<field> '{...}'\` is rejected): ${dottedClauses.join("; ")}.`,
  ];
  if (pureFreeForm.length > 0) {
    const shown = pureFreeForm.slice(0, MAX_SHOWN_JSON_FLAGS).map((flag) => `\`--${flag} '{...}'\``);
    const suffix = pureFreeForm.length > MAX_SHOWN_JSON_FLAGS ? ", …" : "";
    lines.push(
      `- Object flags without declared subfields (e.g. ${shown.join(", ")}${suffix}) take a JSON object string, not dotted flags.`,
    );
  }
  return lines.join("\n");
}

/**
 * Appends a one-line OMP shell-CLI reminder to a Gortex hook block/advisory
 * when the hook text shows MCP object-literal syntax (e.g. `target:{file:...}`)
 * for a container that OMP's shell CLI flattens into dotted flags.
 */
export function appendShellCliHint(message: string, tools: readonly ToolInfo[]): string {
  if (!message || message.includes(BRIEFING_MARKER) || message.includes(INLINE_REMINDER_MARKER)) {
    return message;
  }

  const matchedContainers = new Map<string, DottedContainer>();
  const booleanLeaves = new Set<string>();
  for (const tool of tools) {
    const info = inspectToolCliSchema(tool.parameters);
    if (!info) continue;
    for (const leaf of info.booleanLeaves) booleanLeaves.add(leaf);
    for (const container of info.dottedContainers) {
      if (matchedContainers.has(container.field)) continue;
      const pattern = new RegExp(`\\b${escapeRegExp(container.field)}\\s*:\\s*\\{`);
      if (pattern.test(message)) {
        matchedContainers.set(container.field, container);
      }
    }
  }

  if (matchedContainers.size === 0) return message;

  const containers = [...matchedContainers.values()].sort((a, b) => a.field.localeCompare(b.field));
  const exampleLeaf = preferredExampleLeaf(containers);
  const rejected = containers.map((c) => `\`--${c.flag} '{...}'\``).join(" / ");
  const verb = containers.length === 1 ? "is" : "are";
  const example = exampleLeaf
    ? ` (e.g. \`--${exampleLeaf}${booleanLeaves.has(exampleLeaf) ? "" : " <value>"}\`)`
    : "";
  return `${message}\n\n${INLINE_REMINDER_MARKER} use dotted flags${example} or \`--json '{...}'\` — ${rejected} ${verb} rejected.`;
}

/**
 * Recovers from OMP `tool-cli.ts` `unknown flag` failures on Gortex MCP
 * commands inside `bash` by reporting the exact schema-derived flags directly
 * in `additionalContext`, avoiding an extra `<cmd> --help` round trip.
 */
export function formatShellCliErrorHint(
  errorText: string,
  resolveGortexToolInfo: (commandName: string) => ToolInfo | undefined,
): string {
  if (!errorText) return "";

  const hints: string[] = [];
  const seen = new Set<string>();

  for (const match of errorText.matchAll(UNKNOWN_FLAG_RE)) {
    const cmd = match[1];
    const rawFlag = match[2];
    if (!cmd || !rawFlag) continue;
    const dedupeKey = `${cmd}\0${rawFlag}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const tool = resolveGortexToolInfo(cmd);
    if (!tool) continue;
    const info = inspectToolCliSchema(tool.parameters);
    if (!info) continue;

    const negative = rawFlag.startsWith("no-");
    const bareRaw = negative ? rawFlag.slice(3) : rawFlag;
    const hyphenRaw = rawFlag.replaceAll("_", "-");
    const hyphenBare = bareRaw.replaceAll("_", "-");

    // 1. Underscore spelling of an otherwise valid hyphenated leaf flag.
    if (
      rawFlag !== hyphenRaw &&
      ((!negative && info.allLeaves.has(hyphenRaw)) || (negative && info.booleanLeaves.has(hyphenBare)))
    ) {
      hints.push(`\`${cmd}\` flags use hyphens, not underscores: use \`--${hyphenRaw}\` or \`--json '{...}'\`.`);
      continue;
    }

    // 2. Parent container flag passed as `--target '{...}'` / `--options '{...}'`.
    const parentContainer = info.dottedContainers.find((c) => c.flag === hyphenBare);
    if (parentContainer) {
      const leaves = formatFlagList(parentContainer.leaves);
      const openNote = parentContainer.open ? ` (other \`${parentContainer.field}\` keys require \`--json\`)` : "";
      hints.push(`\`${cmd}\` has no \`--${parentContainer.flag}\` flag; use dotted flags (${leaves}) or \`--json '{...}'\`${openNote}.`);
      continue;
    }

    // 3. Dotted flag attempted on either a free-form JSON object (`--output.format`)
    //    or an undeclared/wrong subfield of a dotted container (`--options.max-tokens`, `--target.path`).
    const dot = hyphenBare.indexOf(".");
    if (dot > 0) {
      const head = hyphenBare.slice(0, dot);
      const jsonObj = info.jsonObjects.find((obj) => obj.flag === head);
      if (jsonObj) {
        hints.push(
          `\`${cmd}\` \`--${jsonObj.flag}\` takes a JSON object string (e.g. \`--${jsonObj.flag} '{"...":...}'\`), not dotted flags; \`--json '{...}'\` also works.`,
        );
        continue;
      }
      const dotted = info.dottedContainers.find((c) => c.flag === head);
      if (dotted) {
        const leaves = formatFlagList(dotted.leaves);
        const tail = dotted.open
          ? `; pass other \`${dotted.field}\` keys via \`--json '{...}'\``
          : `; or pass \`--json '{...}'\``;
        hints.push(`\`${cmd}\` \`${dotted.field}\` only exposes ${leaves}${tail}.`);
      }
    }
  }

  return hints.length > 0 ? `${BRIEFING_MARKER} ${hints.join(" ")}` : "";
}
