// The process seam: everything the extension does to the outside world goes
// through `execFile`, injectable so the test suite can double `gortex hook`.

import { execFile as nodeExecFile } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { extname, posix, win32 } from "node:path";

export interface ExecFileOpts {
  input?: string;
  maxBuffer?: number;
  timeout?: number;
  windowsHide?: boolean;
  signal?: AbortSignal;
}

export interface ProcessDeps {
  /** Resolves with the child's stdout. Stderr is collected and dropped, never inherited. */
  execFile(command: string, args: string[], options?: ExecFileOpts): Promise<string>;
}

/**
 * Resolves `bin` directly or through PATH, or returns undefined.
 * On Windows searches PATHEXT extensions (bare name only when it carries an
 * extension, since npm places an unspawnable sh script beside its `.cmd` shim).
 */
export function resolveExecutable(
  bin: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const windows = platform === "win32";
  const exts = windows ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [];
  if (!windows || extname(bin) !== "") exts.unshift("");
  const rawPath = windows ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
  const joinPath = windows ? win32.join : posix.join;
  const candidates = /[\\/]/.test(bin)
    ? [bin]
    : rawPath
        .split(windows ? win32.delimiter : posix.delimiter)
        .map((dir) => (windows ? dir.replace(/^"|"$/g, "") : dir))
        .filter(Boolean)
        .map((dir) => joinPath(dir, bin));
  for (const candidate of candidates) {
    for (const ext of exts) {
      try {
        accessSync(candidate + ext, windows ? constants.F_OK : constants.X_OK);
        if (statSync(candidate + ext).isFile()) return candidate + ext;
      } catch {
        // not this candidate
      }
    }
  }
  return undefined;
}

const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

function cmdQuote(arg: string): string {
  const quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  return `"${quoted}"`.replace(CMD_META_CHARS, "^$1");
}

/**
 * Escapes a `.cmd`/`.bat` invocation for `cmd.exe` (Node/Bun cannot spawn
 * batch shims directly). `command` stays as written so `cmd.exe` searches PATH.
 */
export function batchCommand(
  command: string,
  args: string[],
  comspec = "cmd.exe",
): { command: string; args: string[] } {
  if (/[\r\n]/.test(command) || args.some((arg) => /[\r\n]/.test(arg))) {
    throw new Error("batchCommand: newlines are not allowed in cmd.exe arguments");
  }
  const line = [win32.normalize(command).replace(CMD_META_CHARS, "^$1"), ...args.map(cmdQuote)].join(" ");
  return { command: comspec, args: ["/d", "/s", "/c", `"${line}"`] };
}

function run(command: string, args: string[], options: ExecFileOpts, extra: ExecFileOptions = {}) {
  const { input, ...rest } = options;
  let pid: number | undefined;
  const done = new Promise<string>((resolve, reject) => {
    const child = nodeExecFile(command, args, { ...rest, ...extra, encoding: "utf8" }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
    pid = child.pid;
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
  return { pid, done };
}

/**
 * Runs a batch file through `cmd.exe` and kills the full process tree on
 * timeout or abort so `gortex` under `cmd.exe` is never orphaned.
 */
function runBatch(batch: { command: string; args: string[] }, options: ExecFileOpts): Promise<string> {
  const { timeout, signal, ...rest } = options;
  if (signal?.aborted) return Promise.reject(new Error("aborted"));
  const { pid, done } = run(batch.command, batch.args, rest, { windowsVerbatimArguments: true });
  done.catch(() => {});
  return new Promise((resolve, reject) => {
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const stop = (reason: Error) => {
      settle();
      if (pid !== undefined) {
        nodeExecFile("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true }, () => {});
      }
      reject(reason);
    };
    const onAbort = () => stop(new Error("aborted"));
    const timer = timeout ? setTimeout(() => stop(new Error("timed out")), timeout) : undefined;
    (timer as { unref?: () => void })?.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    done.then(
      (out) => {
        settle();
        resolve(out);
      },
      (err: unknown) => {
        settle();
        reject(err);
      },
    );
  });
}

/** Real process implementation, narrowed to the `ProcessDeps` seam. */
export const nodeProcessDeps: ProcessDeps = {
  execFile(command, args, options = {}) {
    const file = process.platform === "win32" ? resolveExecutable(command) : undefined;
    if (file && /\.(cmd|bat)$/i.test(file)) {
      return runBatch(batchCommand(command, args, process.env.ComSpec || process.env.COMSPEC), options);
    }
    return run(command, args, options).done;
  },
};
