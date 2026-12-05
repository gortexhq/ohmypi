// Configuration resolution for `ohmypi-gortex`.
//
// Resolution order (first hit wins, read-only on disk):
//   1. Environment variables (`GORTEX_BIN`, `GORTEX_HOOK_MODE`, `GORTEX_ENFORCE`)
//   2. Project OMP plugin overrides (`.omp/plugin-overrides.json#settings["ohmypi-gortex"]`)
//   3. Project sidecar (`.omp/gortex.json`, written by `gortex init`)
//   4. Global OMP plugin settings (`<pluginsDir>/omp-plugins.lock.json#settings["ohmypi-gortex"]`)
//   5. Global sidecar (`<agentDir>/gortex.json`, written by `gortex install`)
//   6. Defaults (`bin = "gortex"`, `hook_mode = "deny"`, `enforce = true`)
//
// Security invariant: neither project plugin overrides nor project sidecars may
// ever choose `bin` (a checked-out repository must never pick the executable).

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type HookMode = "deny" | "enrich" | "consult-unlock" | "nudge";

export const PLUGIN_NAME = "ohmypi-gortex";

/** On-disk shape of `.omp/gortex.json`, `<agentDir>/gortex.json`, and OMP plugin settings. */
export interface SidecarConfig {
  /** Gortex binary. Global layers only; relative to the file's directory. */
  bin?: string;
  /** Hook posture: deny | enrich | consult-unlock | nudge (adaptive-nudge alias). */
  hook_mode?: string;
  /** false mirrors `gortex install --no-hooks`: orientation only, no enforcement. */
  enforce?: boolean;
}

/** Everything the extension needs to run, fully resolved. */
export interface GortexConfig {
  /** Binary invoked as `<bin> hook --agent=oh-my-pi`. */
  bin: string;
  /** Resolved hook posture. */
  mode: HookMode;
  /** Full argv for the hook bridge, e.g. [bin, "hook", "--agent=oh-my-pi", "--mode=enrich"]. */
  hookArgv: string[];
  /** Whether to enforce read discipline on tool_call and session_stop. */
  enforce: boolean;
}

/** Injectable seams for tests; every field defaults to the real environment. */
export interface ResolveConfigOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  home?: string;
  /** OMP agent directory override. Default: resolveAgentDir(env, home). */
  agentDir?: string;
  /** OMP plugins directory override. Default: resolvePluginsDir(env, home). */
  pluginsDir?: string;
  readFile?: (path: string) => string;
  /** Optional existence check seam (used for project config & `.git` boundary). */
  fileExists?: (path: string) => boolean;
}

export const DEFAULT_BIN = "gortex";
export const DEFAULT_HOOK_MODE: HookMode = "deny";

/** Expands a leading `~`, `~/`, or `~\` against `home`. */
export function expandHome(input: string, home: string = homedir()): string {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return join(home, input.slice(2));
  return input;
}

function resolveConfigRoot(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const rawConfigDir = env.PI_CONFIG_DIR?.trim() || ".omp";
  return join(home, rawConfigDir);
}

const VALID_PROFILE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_PROFILE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

function resolveProfile(env: Record<string, string | undefined> = process.env): string {
  const ompProfile = env.OMP_PROFILE;
  const raw = (ompProfile !== undefined ? ompProfile : env.PI_PROFILE)?.trim() ?? "";
  if (!raw || raw.toLowerCase() === "default") return "";
  if (raw.endsWith(".") || WINDOWS_RESERVED_PROFILE_RE.test(raw)) return "";
  return VALID_PROFILE_RE.test(raw) ? raw : "";
}

function resolveProfileRoot(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const root = resolveConfigRoot(env, home);
  const profile = resolveProfile(env);
  return profile ? join(root, "profiles", profile) : root;
}

/**
 * Resolves OMP's active agent directory, matching OMP 19+ `DirResolver` and
 * Go's `ohmypi.AgentDir`:
 * 1. Named non-default `OMP_PROFILE` / `PI_PROFILE` → `<configRoot>/profiles/<profile>/agent`
 *    (takes precedence over `PI_CODING_AGENT_DIR`).
 * 2. Default profile with `$PI_CODING_AGENT_DIR` → expanded override.
 * 3. Default profile fallback → `<configRoot>/agent`.
 */
export function resolveAgentDir(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  const profile = resolveProfile(env);
  if (profile) {
    return join(resolveConfigRoot(env, home), "profiles", profile, "agent");
  }
  const explicit = env.PI_CODING_AGENT_DIR?.trim();
  if (explicit) {
    return resolve(expandHome(explicit, home));
  }
  return join(resolveConfigRoot(env, home), "agent");
}

function defaultDirExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves OMP's plugins directory, matching OMP 19+ `DirResolver`:
 * - Only Linux/macOS honor `$XDG_DATA_HOME/omp`, and only when `XDG_DATA_HOME` is absolute.
 * - Named profiles check `$XDG_DATA_HOME/omp/profiles/<profile>` specifically.
 * - Default profile only uses XDG when `PI_CODING_AGENT_DIR` does not override `<configRoot>/agent`.
 */
export function resolvePluginsDir(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  dirExists: (path: string) => boolean = defaultDirExists,
): string {
  const profile = resolveProfile(env);
  if (platform === "linux" || platform === "darwin") {
    const xdg = env.XDG_DATA_HOME?.trim();
    if (xdg) {
      const expanded = expandHome(xdg, home);
      if (isAbsolute(expanded)) {
        const base = join(expanded, "omp");
        if (profile) {
          const profileBase = join(base, "profiles", profile);
          if (dirExists(profileBase)) {
            return join(profileBase, "plugins");
          }
        } else {
          const defaultAgent = join(resolveConfigRoot(env, home), "agent");
          if (resolveAgentDir(env, home) === defaultAgent && dirExists(base)) {
            return join(base, "plugins");
          }
        }
      }
    }
  }
  return join(resolveProfileRoot(env, home), "plugins");
}

function findProjectConfigPath(
  cwd: string,
  home: string,
  relPaths: readonly string[],
  readFile: (p: string) => string,
  hasFile: (p: string) => boolean,
): string | undefined {
  const resolvedHome = resolve(home);
  let dir = resolve(cwd);
  while (true) {
    if (dir !== resolvedHome) {
      for (const relPath of relPaths) {
        const candidate = join(dir, relPath);
        if (hasFile(candidate)) return candidate;
        try {
          readFile(candidate);
          return candidate;
        } catch {
          // try next relPath at this directory level
        }
      }
    }
    if (dir !== resolvedHome && hasFile(join(dir, ".git"))) {
      return undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Resolves a `bin` value for spawn: `~` expanded, relative path anchored at
 * `baseDir`, bare executable name left for PATH lookup.
 */
export function resolveBin(bin: string, baseDir: string, home: string = homedir()): string {
  const expanded = expandHome(bin.trim(), home);
  if (!expanded) return DEFAULT_BIN;
  if (!/[\\/]/.test(expanded) || isAbsolute(expanded)) return expanded;
  return resolve(baseDir, expanded);
}

/** Sidecar paths, nearest first. A project file wins over the global one. */
export function sidecarPaths(cwd: string, agentDir: string): [string, string] {
  return [join(cwd, ".omp", "gortex.json"), join(agentDir, "gortex.json")];
}

/** Resolves effective sidecar paths (walking ancestors for the project sidecar). */
export function resolveSidecarPaths(
  cwd: string,
  agentDir: string,
  opts: Pick<ResolveConfigOptions, "home" | "readFile" | "fileExists"> = {},
): [string, string] {
  const home = opts.home ?? homedir();
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const hasFile = opts.fileExists ?? (opts.readFile ? () => false : (p: string) => existsSync(p));
  const project =
    findProjectConfigPath(cwd, home, [join(".omp", "gortex.json")], readFile, hasFile) ??
    join(cwd, ".omp", "gortex.json");
  return [project, join(agentDir, "gortex.json")];
}

function readJsonRecord(path: string, readFile: (p: string) => string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFile(path);
  } catch {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readSidecar(path: string, readFile: (p: string) => string): SidecarConfig {
  return readJsonRecord(path, readFile) as SidecarConfig;
}

/** Reads `settings["ohmypi-gortex"]` from OMP's `plugin-overrides.json` or `omp-plugins.lock.json`. */
function readPluginSettings(path: string, readFile: (p: string) => string): SidecarConfig {
  const doc = readJsonRecord(path, readFile);
  const settings = doc.settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return {};
  const entry = (settings as Record<string, unknown>)[PLUGIN_NAME];
  return entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as SidecarConfig) : {};
}

/** Parses a recognised hook posture, or returns undefined so lower layers can supply one. */
export function parseHookMode(mode: unknown): HookMode | undefined {
  if (typeof mode !== "string") return undefined;
  switch (mode.trim().toLowerCase()) {
    case "deny":
      return "deny";
    case "enrich":
      return "enrich";
    case "consult-unlock":
      return "consult-unlock";
    case "nudge":
    case "adaptive-nudge":
      return "nudge";
    default:
      return undefined;
  }
}

/**
 * Hook postures the Go side accepts. Anything unrecognised (including empty)
 * collapses to `"deny"`, matching Gortex's own default.
 */
export function normalizeMode(mode: string | undefined): HookMode {
  return parseHookMode(mode) ?? DEFAULT_HOOK_MODE;
}

/** Accepts standard shell boolean spellings; anything else is undefined. */
export function parseBoolean(value: string | undefined): boolean | undefined {
  switch ((value ?? "").trim().toLowerCase()) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    case "0":
    case "false":
    case "no":
    case "off":
      return false;
    default:
      return undefined;
  }
}

function firstString(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function firstBool(...values: (boolean | undefined)[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

export function resolveConfig(opts: ResolveConfigOptions = {}): GortexConfig {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  const agentDir = opts.agentDir ?? resolveAgentDir(env, home);
  const pluginsDir = opts.pluginsDir ?? resolvePluginsDir(env, home);
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));

  const hasFile = opts.fileExists ?? (opts.readFile ? () => false : (p: string) => existsSync(p));
  const projectOverridesPath = findProjectConfigPath(
    cwd,
    home,
    [join(".omp", "plugin-overrides.json"), join(".pi", "plugin-overrides.json")],
    readFile,
    hasFile,
  );
  const projectSidecarPath = findProjectConfigPath(cwd, home, [join(".omp", "gortex.json")], readFile, hasFile);
  const globalLockPath = join(pluginsDir, "omp-plugins.lock.json");
  const globalSidecarPath = join(agentDir, "gortex.json");

  const projectPlugin = projectOverridesPath ? readPluginSettings(projectOverridesPath, readFile) : {};
  const projectSidecar = projectSidecarPath ? readSidecar(projectSidecarPath, readFile) : {};
  const globalPlugin = readPluginSettings(globalLockPath, readFile);
  const globalSidecar = readSidecar(globalSidecarPath, readFile);

  // Checked-out repositories must never pick the executable, so neither
  // `.omp/plugin-overrides.json` nor `.omp/gortex.json` may set `bin`.
  const envBin = firstString(env.GORTEX_BIN);
  const globalPluginBin = firstString(globalPlugin.bin);
  const globalSidecarBin = firstString(globalSidecar.bin);
  const bin = envBin
    ? resolveBin(envBin, cwd, home)
    : globalPluginBin
      ? resolveBin(globalPluginBin, dirname(globalLockPath), home)
      : globalSidecarBin
        ? resolveBin(globalSidecarBin, dirname(globalSidecarPath), home)
        : DEFAULT_BIN;

  // Invalid hook_mode values fall through to lower layers before the default.
  const mode =
    parseHookMode(env.GORTEX_HOOK_MODE) ??
    parseHookMode(projectPlugin.hook_mode) ??
    parseHookMode(projectSidecar.hook_mode) ??
    parseHookMode(globalPlugin.hook_mode) ??
    parseHookMode(globalSidecar.hook_mode) ??
    DEFAULT_HOOK_MODE;
  const hookArgv = [bin, "hook", "--agent=oh-my-pi"];
  // "deny" is the hook's own default, so it rides as an absent flag.
  if (mode !== DEFAULT_HOOK_MODE) hookArgv.push(`--mode=${mode}`);

  const enforce =
    firstBool(
      parseBoolean(env.GORTEX_ENFORCE),
      typeof projectPlugin.enforce === "boolean" ? projectPlugin.enforce : undefined,
      typeof projectSidecar.enforce === "boolean" ? projectSidecar.enforce : undefined,
      typeof globalPlugin.enforce === "boolean" ? globalPlugin.enforce : undefined,
      typeof globalSidecar.enforce === "boolean" ? globalSidecar.enforce : undefined,
    ) ?? true;

  return { bin, mode, hookArgv, enforce };
}
