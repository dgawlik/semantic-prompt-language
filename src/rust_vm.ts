import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { SignatureCatalog } from "./catalog.js";
import { canonicalJsonParse, canonicalJsonStringify } from "./canonical.js";
import { EffectRecord, NormativeTrace, VmLimits } from "./vm.js";

export interface RustVmEnvelopeOptions {
  bytecode: string;
  catalog?: SignatureCatalog;
  inputs?: Record<string, unknown>;
  initialState?: Record<string, unknown>;
  limits?: Partial<VmLimits>;
  mounts?: Record<string, string>;
  mcpServers?: Record<string, unknown>;
  jsToolsPath?: string;
  toolsWorker?: { command: string; args?: string[] };
  replayEffects?: EffectRecord[];
  strictReplay?: boolean;
  walPath?: string;
  binaryPath?: string;
  quiet?: boolean;
  streamStderr?: boolean;
  onStderr?: (chunk: string) => void;
}

/**
 * Locate the compiled Rust `spl-vm` executable (explicit override -> SPL_VM_BIN ->
 * ./vm/target/release/spl-vm -> ./vm/target/debug/spl-vm -> PATH).
 */
export function resolveRustVmBinary(explicitPath?: string): string {
  if (explicitPath) return explicitPath;
  if (process.env.SPL_VM_BIN) return process.env.SPL_VM_BIN;

  const exe = process.platform === "win32" ? "spl-vm.exe" : "spl-vm";
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoots = [
    path.resolve(here, "..", ".."), // dist/src -> repo root
    path.resolve(here, ".."),       // src -> repo root
    process.cwd(),
  ];

  for (const root of repoRoots) {
    const rel = path.join(root, "vm", "target", "release", exe);
    if (fs.existsSync(rel)) return rel;
    const dbg = path.join(root, "vm", "target", "debug", exe);
    if (fs.existsSync(dbg)) return dbg;
  }

  return exe;
}

/**
 * Execute compiled `SPLB 6` bytecode on the standalone Rust `spl-vm` binary via `--envelope -`.
 */
export async function runRustVm(options: RustVmEnvelopeOptions): Promise<NormativeTrace> {
  const bin = resolveRustVmBinary(options.binaryPath);
  const envelope: Record<string, unknown> = {
    bytecode: options.bytecode,
    inputs: options.inputs ?? {},
    initial_state: options.initialState ?? {},
    strict_replay: Boolean(options.strictReplay),
  };
  if (options.catalog) envelope.catalog = options.catalog;
  if (options.limits) envelope.limits = options.limits;
  if (options.mounts) envelope.mounts = options.mounts;
  if (options.mcpServers) envelope.mcp_servers = options.mcpServers;
  if (options.toolsWorker) {
    envelope.tools_worker = options.toolsWorker;
  } else if (options.jsToolsPath) {
    envelope.tools_worker = { js_tools: path.resolve(options.jsToolsPath) };
  }
  if (options.replayEffects) envelope.replay_effects = options.replayEffects;
  if (options.walPath) envelope.wal_path = path.resolve(options.walPath);
  if (options.quiet !== undefined) envelope.quiet = Boolean(options.quiet);

  const payload = canonicalJsonStringify(envelope);

  return new Promise<NormativeTrace>((resolve, reject) => {
    const child = spawn(bin, ["run", "--envelope", "-"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (options.onStderr) {
        options.onStderr(chunk);
      } else if (options.streamStderr) {
        process.stderr.write(chunk);
      }
    });

    child.on("error", (err) => {
      reject(new Error(`Failed to launch spl-vm ('${bin}'): ${err.message}`));
    });

    child.on("close", (code) => {
      // Exit code 0 = ok, 1 = VM trap (valid trace JSON on stdout), 2 = verify/CLI error
      if (code === 0 || code === 1) {
        try {
          const parsed = canonicalJsonParse(stdout.trim()) as unknown as NormativeTrace;
          resolve(parsed);
        } catch (err) {
          reject(
            new Error(
              `spl-vm returned invalid trace JSON (exit ${code}): ${err instanceof Error ? err.message : String(err)}\nstderr: ${stderr}`
            )
          );
        }
        return;
      }
      reject(new Error(`spl-vm failed (exit ${code}): ${stderr.trim() || stdout.trim()}`));
    });

    child.stdin.write(payload);
    child.stdin.end();
  });
}
