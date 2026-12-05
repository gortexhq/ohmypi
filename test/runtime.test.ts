import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { batchCommand, resolveExecutable } from "../src/runtime.ts";

describe("runtime helpers", () => {
  test("resolveExecutable finds an executable on PATH and returns undefined when absent", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(path.join(os.tmpdir(), "ohmypi-gortex-rt-"));
    try {
      const bin = path.join(dir, "gortex-test-bin");
      writeFileSync(bin, "#!/bin/sh\n", "utf8");
      chmodSync(bin, 0o755);

      expect(resolveExecutable("gortex-test-bin", { PATH: dir }, "linux")).toBe(bin);
      expect(resolveExecutable(bin, {}, "linux")).toBe(bin);
      expect(resolveExecutable("nonexistent-gortex-bin", { PATH: dir }, "linux")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("batchCommand wraps .cmd/.bat invocations safely for cmd.exe", () => {
    const res = batchCommand("C:\\Program Files\\gortex.cmd", ["hook", "--agent=oh-my-pi", "a&b"], "C:\\Windows\\System32\\cmd.exe");
    expect(res.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(res.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(res.args[3]).toContain("^&");
    expect(res.args[3]).toContain("--agent=oh-my-pi");
    expect(() => batchCommand("gortex.cmd", ["hook\nmalicious"])).toThrow(/newlines/);
  });
});
