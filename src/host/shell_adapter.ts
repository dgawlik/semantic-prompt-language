import { execFile } from "node:child_process";
import * as path from "node:path";
import { SignatureCatalog } from "../catalog.js";
import { SplObject, SplRecoverableError, makeSplObject } from "../canonical.js";
import { EffectDispatchResult } from "../interpreter.js";

type ShellKind = "powershell" | "cmd" | "posix";

function detectShell(explicitShell?: string): { bin: string; kind: ShellKind } {
  const bin = explicitShell ?? (process.platform === "win32" ? "powershell.exe" : "/bin/sh");
  const base = path.basename(bin).toLowerCase().replace(/\.exe$/, "");
  if (base === "powershell" || base === "pwsh") {
    return { bin, kind: "powershell" };
  }
  if (base === "cmd") {
    return { bin, kind: "cmd" };
  }
  return { bin, kind: "posix" };
}

function quoteShellArg(val: string, kind: ShellKind): string {
  switch (kind) {
    case "powershell":
      return `'${val.replace(/'/g, "''")}'`;
    case "posix":
      return `'${val.replace(/'/g, "'\\''")}'`;
    case "cmd":
      return `"${val.replace(/"/g, '""')}"`;
  }
}

function escapeInsideSingleQuotes(val: string, kind: ShellKind): string {
  if (kind === "powershell") return val.replace(/'/g, "''");
  if (kind === "posix") return val.replace(/'/g, "'\\''");
  return val;
}

function escapeInsideDoubleQuotes(val: string, kind: ShellKind): string {
  if (kind === "powershell") return val.replace(/`/g, "``").replace(/"/g, '`"').replace(/\$/g, "`$");
  if (kind === "posix") return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`");
  return val.replace(/"/g, '""');
}

function renderShellCommand(template: string, args: SplObject, kind: ShellKind): string {
  return template.replace(
    /(['"]?)\$\{([A-Za-z_][A-Za-z0-9_]*)\}(['"]?)/g,
    (full, pre: string, key: string, post: string) => {
      const val = args[key];
      const wrappedSingle = pre === "'" && post === "'";
      const wrappedDouble = pre === '"' && post === '"';

      if (val === undefined || val === null) {
        if (wrappedSingle || wrappedDouble) return "";
        return `${pre}${post}`;
      }

      const str = String(val);
      if (wrappedSingle) {
        return `'${escapeInsideSingleQuotes(str, kind)}'`;
      }
      if (wrappedDouble) {
        return `"${escapeInsideDoubleQuotes(str, kind)}"`;
      }
      return `${pre}${quoteShellArg(str, kind)}${post}`;
    }
  );
}

function buildShellArgs(renderedCommand: string, kind: ShellKind): string[] {
  switch (kind) {
    case "powershell":
      return [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `${renderedCommand}\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`,
      ];
    case "cmd":
      return ["/d", "/s", "/c", renderedCommand];
    case "posix":
      return ["-c", renderedCommand];
  }
}

function buildShellEnv(allowlist: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  const pathVal = process.env.PATH ?? process.env.Path;
  if (pathVal !== undefined) env.PATH = pathVal;

  if (process.platform === "win32") {
    for (const k of ["PATHEXT", "SystemRoot", "ComSpec", "TEMP", "TMP"]) {
      if (process.env[k] !== undefined) env[k] = process.env[k]!;
    }
  }

  for (const k of allowlist) {
    if (process.env[k] !== undefined) {
      env[k] = process.env[k]!;
    }
  }
  return env;
}

function truncateUtf8(buf: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (buf.byteLength <= maxBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

export class ShellProfileAdapter {
  constructor(
    private readonly catalog: SignatureCatalog,
    private readonly rootMounts: Record<string, string>
  ) {}

  async execute(profileName: string, args: SplObject): Promise<EffectDispatchResult> {
    const profile = this.catalog.shell_profiles[profileName];
    if (!profile) {
      return {
        outcome: {
          status: "error",
          error: new SplRecoverableError("POLICY_DENIED", `Unknown shell profile '${profileName}'`, false).errObj,
        },
      };
    }

    const cwd = this.rootMounts[profile.cwd_root];
    if (!cwd) {
      return {
        outcome: {
          status: "error",
          error: new SplRecoverableError(
            "POLICY_DENIED",
            `Shell profile cwd_root '${profile.cwd_root}' is not mounted`,
            false
          ).errObj,
        },
      };
    }

    const { bin, kind } = detectShell(profile.shell);
    const renderedCommand = renderShellCommand(profile.command, args, kind);
    const shellArgs = buildShellArgs(renderedCommand, kind);
    const env = buildShellEnv(profile.env_allowlist);

    return new Promise<EffectDispatchResult>((resolve) => {
      const startMs = Date.now();
      const child = execFile(
        bin,
        shellArgs,
        {
          cwd,
          env,
          shell: false,
          timeout: profile.timeout_ms,
          maxBuffer: Math.max(profile.max_stdout_bytes, profile.max_stderr_bytes) * 4 + 65536,
          encoding: "buffer",
        },
        (err, stdoutBuf, stderrBuf) => {
          const latencyMs = Date.now() - startMs;
          const outB = Buffer.isBuffer(stdoutBuf) ? stdoutBuf : Buffer.from(stdoutBuf ?? "");
          const errB = Buffer.isBuffer(stderrBuf) ? stderrBuf : Buffer.from(stderrBuf ?? "");

          if (err && (err as NodeJS.ErrnoException & { killed?: boolean }).killed) {
            resolve({
              outcome: {
                status: "error",
                error: new SplRecoverableError(
                  "SHELL_ERROR",
                  `Shell profile '${profileName}' timed out after ${profile.timeout_ms}ms`,
                  true
                ).errObj,
              },
              non_normative_meta: { latency_ms: latencyMs },
            });
            return;
          }

          const codeNum =
            err && typeof (err as { code?: unknown }).code === "number"
              ? ((err as unknown as { code: number }).code as number)
              : err
                ? null
                : 0;

          if (codeNum === null) {
            resolve({
              outcome: {
                status: "error",
                error: new SplRecoverableError(
                  "SHELL_ERROR",
                  `Failed to spawn shell '${bin}' for profile '${profileName}': ${err?.message ?? "unknown error"}`,
                  false
                ).errObj,
              },
              non_normative_meta: { latency_ms: latencyMs },
            });
            return;
          }

          const outTrunc = truncateUtf8(outB, profile.max_stdout_bytes);
          const errTrunc = truncateUtf8(errB, profile.max_stderr_bytes);

          resolve({
            outcome: {
              status: "ok",
              value: makeSplObject([
                ["exit_code", BigInt(codeNum)],
                ["stderr", errTrunc.text],
                ["stdout", outTrunc.text],
                ["truncated", outTrunc.truncated || errTrunc.truncated],
              ]),
            },
            non_normative_meta: { latency_ms: latencyMs },
          });
        }
      );
      void child;
    });
  }
}
