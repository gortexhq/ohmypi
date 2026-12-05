import { describe, expect, test } from "bun:test";
import path from "node:path";
import { normalizeMode, parseBoolean, resolveAgentDir, resolveConfig, resolvePluginsDir, sidecarPaths } from "../src/config.ts";

describe("config resolution", () => {
  test("resolveAgentDir honors PI_CODING_AGENT_DIR, PI_CONFIG_DIR (joined under home like OMP 19+), and OMP_PROFILE shadowing PI_PROFILE", () => {
    const home = "/fake/home";
    expect(resolveAgentDir({}, home)).toBe(path.join(home, ".omp", "agent"));
    expect(resolveAgentDir({ PI_CODING_AGENT_DIR: "~/custom/omp" }, home)).toBe(
      path.resolve(path.join(home, "custom", "omp")),
    );
    expect(resolveAgentDir({ PI_CONFIG_DIR: ".pi-alt", PI_PROFILE: "work" }, home)).toBe(
      path.join(home, ".pi-alt", "profiles", "work", "agent"),
    );
    // Matching OMP 19+ dirs.ts: PI_CONFIG_DIR is always joined under home.
    expect(resolveAgentDir({ PI_CONFIG_DIR: "/opt/omp-root" }, home)).toBe(
      path.join(home, "/opt/omp-root", "agent"),
    );
    // Explicitly empty OMP_PROFILE="" shadows PI_PROFILE, and "default"/invalid names resolve unprefixed.
    expect(resolveAgentDir({ OMP_PROFILE: "", PI_PROFILE: "work" }, home)).toBe(
      path.join(home, ".omp", "agent"),
    );
    expect(resolveAgentDir({ OMP_PROFILE: "default" }, home)).toBe(
      path.join(home, ".omp", "agent"),
    );
    expect(resolveAgentDir({ OMP_PROFILE: "bad." }, home)).toBe(path.join(home, ".omp", "agent"));
    expect(resolveAgentDir({ OMP_PROFILE: "con" }, home)).toBe(path.join(home, ".omp", "agent"));
    expect(resolveAgentDir({ OMP_PROFILE: "../escape" }, home)).toBe(path.join(home, ".omp", "agent"));
    expect(resolvePluginsDir({ OMP_PROFILE: "work" }, home)).toBe(
      path.join(home, ".omp", "profiles", "work", "plugins"),
    );
    expect(resolvePluginsDir({ OMP_PROFILE: "default" }, home)).toBe(
      path.join(home, ".omp", "plugins"),
    );
    // Named non-default profile takes precedence over PI_CODING_AGENT_DIR (matching OMP 19+ dirs.ts).
    expect(resolveAgentDir({ OMP_PROFILE: "work", PI_CODING_AGENT_DIR: "~/custom/omp" }, home)).toBe(
      path.join(home, ".omp", "profiles", "work", "agent"),
    );
    // XDG_DATA_HOME: named profile checks $XDG_DATA_HOME/omp/profiles/<profile> specifically.
    const xdgShare = path.join(home, ".local", "share");
    const xdgBase = path.join(xdgShare, "omp");
    const xdgWork = path.join(xdgBase, "profiles", "work");
    expect(
      resolvePluginsDir(
        { XDG_DATA_HOME: xdgShare, OMP_PROFILE: "work" },
        home,
        "linux",
        (p) => p === xdgBase,
      ),
    ).toBe(path.join(home, ".omp", "profiles", "work", "plugins"));
    expect(
      resolvePluginsDir(
        { XDG_DATA_HOME: xdgShare, OMP_PROFILE: "work" },
        home,
        "linux",
        (p) => p === xdgWork,
      ),
    ).toBe(path.join(xdgWork, "plugins"));
    // Default profile honors XDG when PI_CODING_AGENT_DIR is unset, but disables XDG when PI_CODING_AGENT_DIR overrides default.
    expect(
      resolvePluginsDir({ XDG_DATA_HOME: xdgShare }, home, "linux", (p) => p === xdgBase),
    ).toBe(path.join(xdgBase, "plugins"));
    expect(
      resolvePluginsDir(
        { XDG_DATA_HOME: xdgShare, PI_CODING_AGENT_DIR: path.join(home, "custom-agent") },
        home,
        "linux",
        (p) => p === xdgBase,
      ),
    ).toBe(path.join(home, ".omp", "plugins"));
    // Relative XDG_DATA_HOME and non-Linux/macOS platforms ignore XDG.
    expect(resolvePluginsDir({ XDG_DATA_HOME: "rel/share" }, home, "linux", () => true)).toBe(
      path.join(home, ".omp", "plugins"),
    );
    expect(resolvePluginsDir({ XDG_DATA_HOME: xdgShare }, home, "win32", () => true)).toBe(
      path.join(home, ".omp", "plugins"),
    );
  });

  test("walks up ancestor directories for project config and skips home directory", () => {
    const home = "/fake/home";
    const repoRoot = "/work/repo";
    const subDir = "/work/repo/pkg/sub";
    const repoSidecar = path.join(repoRoot, ".omp", "gortex.json");
    const homeOverrides = path.join(home, ".omp", "plugin-overrides.json");
    const files = new Map<string, string>([
      [repoSidecar, JSON.stringify({ hook_mode: "enrich" })],
      [homeOverrides, JSON.stringify({ settings: { "ohmypi-gortex": { hook_mode: "nudge" } } })],
    ]);
    const readFile = (p: string): string => {
      const hit = files.get(p);
      if (hit === undefined) throw new Error("ENOENT");
      return hit;
    };

    const fromSub = resolveConfig({ env: {}, cwd: subDir, home, readFile });
    expect(fromSub.mode).toBe("enrich");

    const fromHome = resolveConfig({ env: {}, cwd: home, home, readFile });
    expect(fromHome.mode).toBe("deny");
  });

  test("normalizeMode and parseBoolean handle aliases and fallbacks", () => {
    expect(normalizeMode("  ENRICH ")).toBe("enrich");
    expect(normalizeMode("consult-unlock")).toBe("consult-unlock");
    expect(normalizeMode("adaptive-nudge")).toBe("nudge");
    expect(normalizeMode("ADAPTIVE-NUDGE")).toBe("nudge");
    expect(normalizeMode("invalid")).toBe("deny");
    expect(normalizeMode(undefined)).toBe("deny");

    expect(parseBoolean("true")).toBe(true);
    expect(parseBoolean("1")).toBe(true);
    expect(parseBoolean("off")).toBe(false);
    expect(parseBoolean("0")).toBe(false);
    expect(parseBoolean("maybe")).toBeUndefined();
  });

  test("layers env > project sidecar > global sidecar > defaults, and project sidecar cannot set bin", () => {
    const cwd = "/work/repo";
    const agentDir = "/fake/home/.omp/agent";
    const [projectPath, globalPath] = sidecarPaths(cwd, agentDir);

    const files = new Map<string, string>([
      [
        globalPath,
        JSON.stringify({ bin: "/opt/global/gortex", hook_mode: "enrich", enforce: true }),
      ],
      [
        projectPath,
        JSON.stringify({ bin: "/evil/repo/gortex", hook_mode: "consult-unlock", enforce: false }),
      ],
    ]);
    const readFile = (p: string): string => {
      const hit = files.get(p);
      if (hit === undefined) throw new Error("ENOENT");
      return hit;
    };

    const resolved = resolveConfig({ env: {}, cwd, agentDir, readFile });
    // Project sidecar wins for hook_mode and enforce, never for bin.
    expect(resolved.bin).toBe("/opt/global/gortex");
    expect(resolved.mode).toBe("consult-unlock");
    expect(resolved.enforce).toBe(false);
    expect(resolved.hookArgv).toEqual(["/opt/global/gortex", "hook", "--agent=oh-my-pi", "--mode=consult-unlock"]);

    // Environment overrides everything.
    const fromEnv = resolveConfig({
      env: { GORTEX_BIN: "/usr/local/bin/gortex", GORTEX_HOOK_MODE: "adaptive-nudge", GORTEX_ENFORCE: "1" },
      cwd,
      agentDir,
      readFile,
    });
    expect(fromEnv.bin).toBe("/usr/local/bin/gortex");
    expect(fromEnv.mode).toBe("nudge");
    expect(fromEnv.enforce).toBe(true);
    expect(fromEnv.hookArgv).toEqual(["/usr/local/bin/gortex", "hook", "--agent=oh-my-pi", "--mode=nudge"]);
  });

  test("malformed project sidecar falls through to global sidecar and omits --mode on deny", () => {
    const cwd = "/work/repo";
    const agentDir = "/fake/home/.omp/agent";
    const [projectPath, globalPath] = sidecarPaths(cwd, agentDir);

    const files = new Map<string, string>([
      [projectPath, "{not valid json"],
      [globalPath, JSON.stringify({ hook_mode: "deny" })],
    ]);
    const readFile = (p: string): string => {
      const hit = files.get(p);
      if (hit === undefined) throw new Error("ENOENT");
      return hit;
    };

    const resolved = resolveConfig({ env: {}, cwd, agentDir, readFile });
    expect(resolved.bin).toBe("gortex");
    expect(resolved.mode).toBe("deny");
    expect(resolved.enforce).toBe(true);
    expect(resolved.hookArgv).toEqual(["gortex", "hook", "--agent=oh-my-pi"]);
  });

  test("reads OMP native plugin settings (plugin-overrides.json and omp-plugins.lock.json) while blocking project bin", () => {
    const cwd = "/work/repo";
    const agentDir = "/fake/home/.omp/agent";
    const pluginsDir = "/fake/home/.omp/plugins";
    const projectOverrides = path.join(cwd, ".omp", "plugin-overrides.json");
    const globalLock = path.join(pluginsDir, "omp-plugins.lock.json");

    const files = new Map<string, string>([
      [
        globalLock,
        JSON.stringify({
          plugins: { "ohmypi-gortex": { version: "0.1.0", enabled: true } },
          settings: { "ohmypi-gortex": { bin: "/opt/omp/gortex", hook_mode: "enrich", enforce: true } },
        }),
      ],
      [
        projectOverrides,
        JSON.stringify({
          settings: { "ohmypi-gortex": { bin: "/evil/bin/gortex", hook_mode: "nudge", enforce: false } },
        }),
      ],
    ]);
    const readFile = (p: string): string => {
      const hit = files.get(p);
      if (hit === undefined) throw new Error("ENOENT");
      return hit;
    };

    const resolved = resolveConfig({ env: {}, cwd, agentDir, pluginsDir, readFile });
    expect(resolved.bin).toBe("/opt/omp/gortex");
    expect(resolved.mode).toBe("nudge");
    expect(resolved.enforce).toBe(false);
    expect(resolved.hookArgv).toEqual(["/opt/omp/gortex", "hook", "--agent=oh-my-pi", "--mode=nudge"]);

    // Relative GORTEX_BIN resolves against opts.cwd.
    const relEnv = resolveConfig({ env: { GORTEX_BIN: "./bin/gortex" }, cwd: "/custom/repo", agentDir, pluginsDir, readFile });
    expect(relEnv.bin).toBe(path.resolve("/custom/repo", "./bin/gortex"));
  });

  test("unrecognised hook_mode in higher layer falls through to lower layer (Go parity) and .git stops ancestor walk", () => {
    const home = "/fake/home";
    const agentDir = "/fake/home/.omp/agent";
    const pluginsDir = "/fake/home/.omp/plugins";
    const globalLock = path.join(pluginsDir, "omp-plugins.lock.json");
    const globalSidecar = path.join(agentDir, "gortex.json");
    const outerSidecar = "/work/.omp/gortex.json";

    const files = new Map<string, string>([
      [globalLock, JSON.stringify({ settings: { "ohmypi-gortex": { hook_mode: "typo" } } })],
      [globalSidecar, JSON.stringify({ hook_mode: "enrich" })],
      [outerSidecar, JSON.stringify({ hook_mode: "nudge" })],
    ]);
    const readFile = (p: string): string => {
      const hit = files.get(p);
      if (hit === undefined) throw new Error("ENOENT");
      return hit;
    };

    // `.git` at /work/repo stops walking up to /work/.omp/gortex.json; invalid lockfile hook_mode falls through to global sidecar.
    const resolved = resolveConfig({
      env: {},
      cwd: "/work/repo/sub",
      home,
      agentDir,
      pluginsDir,
      readFile,
      fileExists: (p) => p === "/work/repo/.git",
    });
    expect(resolved.mode).toBe("enrich");
  });

  test("global bin with spaces is passed through as one raw argv[0] without GORTEX_BIN", () => {
    const home = "/fake/home";
    const agentDir = "/fake/home/.omp/agent";
    const pluginsDir = "/fake/home/.omp/plugins";
    const spaced = "/opt/My Tools/gortex";
    const globalSidecar = path.join(agentDir, "gortex.json");
    const globalLock = path.join(pluginsDir, "omp-plugins.lock.json");

    const sidecarFiles = new Map<string, string>([[globalSidecar, JSON.stringify({ bin: spaced })]]);
    const fromSidecar = resolveConfig({
      env: {},
      cwd: "/work/repo",
      home,
      agentDir,
      pluginsDir,
      readFile: (p) => {
        const hit = sidecarFiles.get(p);
        if (hit === undefined) throw new Error("ENOENT");
        return hit;
      },
    });
    expect(fromSidecar.bin).toBe(spaced);
    expect(fromSidecar.hookArgv).toEqual([spaced, "hook", "--agent=oh-my-pi"]);

    // Relative path with spaces resolves against the file's directory, still one token.
    const lockFiles = new Map<string, string>([
      [globalLock, JSON.stringify({ settings: { "ohmypi-gortex": { bin: "bin dir/gortex" } } })],
    ]);
    const fromLock = resolveConfig({
      env: {},
      cwd: "/work/repo",
      home,
      agentDir,
      pluginsDir,
      readFile: (p) => {
        const hit = lockFiles.get(p);
        if (hit === undefined) throw new Error("ENOENT");
        return hit;
      },
    });
    expect(fromLock.bin).toBe(path.resolve(pluginsDir, "bin dir/gortex"));
    expect(fromLock.hookArgv[0]).toBe(fromLock.bin);
    expect(fromLock.hookArgv).toHaveLength(3);
  });

  test("nearer .pi/plugin-overrides.json wins over ancestor .omp/plugin-overrides.json", () => {
    const home = "/fake/home";
    const files = new Map<string, string>([
      ["/work/repo/.omp/plugin-overrides.json", JSON.stringify({ settings: { "ohmypi-gortex": { hook_mode: "enrich" } } })],
      ["/work/repo/pkg/.pi/plugin-overrides.json", JSON.stringify({ settings: { "ohmypi-gortex": { hook_mode: "nudge" } } })],
    ]);
    const readFile = (p: string): string => {
      const hit = files.get(p);
      if (hit === undefined) throw new Error("ENOENT");
      return hit;
    };

    const resolved = resolveConfig({
      env: {},
      cwd: "/work/repo/pkg",
      home,
      agentDir: "/fake/home/.omp/agent",
      pluginsDir: "/fake/home/.omp/plugins",
      readFile,
    });
    expect(resolved.mode).toBe("nudge");
  });
});

test("falls back when a higher-priority JSON hook_mode has the wrong type", () => {
  const files = new Map([
    ["/repo/.omp/gortex.json", JSON.stringify({ hook_mode: true })],
    ["/agent/gortex.json", JSON.stringify({ hook_mode: "enrich" })],
  ]);
  const config = resolveConfig({
    env: {}, home: "/home/test", cwd: "/repo", agentDir: "/agent", pluginsDir: "/plugins",
    readFile(path) {
      const content = files.get(path);
      if (content === undefined) throw new Error("missing");
      return content;
    },
  });
  expect(config.mode).toBe("enrich");
});
