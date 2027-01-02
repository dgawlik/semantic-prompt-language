#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SplCompileError,
  SplTrap,
  auditLinkedPackage,
  buildLockfileFromAudit,
  check,
  compile,
  compileAndLoad,
  compileAndLoadPackage,
  compileAndLoadPackageWasm,
  compileAndLoadWasm,
  compileWasm,
  createDefaultFx,
  createDeniedTestFx,
  findPackageRoot,
  formatAuditTree,
  formatTy,
  formatVerifyReport,
  generateLlmContext,
  isEnumTag,
  linkAndCheckPackage,
  runSplTests,
  runSplTestsWasm,
  runTestWithTimeout,
  scaffoldPackage,
  serializeLockfile,
  verifyProgram,
} from "./index.js";

const VERSION = "6.0.0";

function printHelp(): void {
  console.log(
    [
      `SPL v${VERSION} — Sound Algebraic-Subtyping Language, Package Toolchain & Effect Auditor`,
      "",
      "USAGE:",
      "  spl init [dir] [--app | --lib] [--name <pkg>] [--force]",
      "  spl install [dir] [--frozen]",
      "  spl update [dir]",
      "  spl check [path] [--all-tests] [--no-tests] [--timeout <ms>] [--frozen] [--target <js|wasm-gc>]",
      "  spl verify [path] [--mode <deductive|bounded>] [--bound <k>] [--fn <name>] [--solver <z3|cvc5|builtin|path>] [--timeout-ms <ms>] [--rlimit <n>] [--check-traps] [--check-termination] [--strict] [--emit-smt <dir>] [--emit-test] [--json]",
      "  spl test [path] [--filter <pattern>] [--all] [--timeout <ms>] [--target <js|wasm-gc>]",
      "  spl build [path] [--out <dir>] [--runtime <import-spec>] [--target <js|wasm-gc>]",
      "  spl run [path] [--fn <name>] [--args <json-array>] [--target <js|wasm-gc>]",
      "  spl audit [path] [--diff] [--json] [--deny <effect>]",
      "  spl context [path] [--json] [--deps-only] [--max-bytes <n>]",
      "  spl inspect [path] [--json]",
    ].join("\n")
  );
}

function getFlag(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
  const prefix = `${name}=`;
  const eq = argv.find((a) => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
}

function getMultiFlag(argv: string[], name: string): string[] {
  const out: string[] = [];
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) {
      out.push(argv[++i]);
    } else if (argv[i].startsWith(prefix)) {
      out.push(argv[i].slice(prefix.length));
    }
  }
  return out;
}

function getPositionalTarget(argv: string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--") break;
    if (tok.startsWith("-")) {
      // Skip value for known value-taking flags
      if (["--name", "--timeout", "--timeout-ms", "--rlimit", "--mode", "--bound", "--solver", "--emit-smt", "--filter", "--out", "--runtime", "--fn", "--args", "--deny", "--max-bytes", "--target"].includes(tok)) {
        i++;
      }
      continue;
    }
    return tok;
  }
  return undefined;
}

function resolveTarget(rawTarget?: string): { mode: "package"; rootDir: string } | { mode: "file"; filePath: string } {
  const t = rawTarget ? path.resolve(rawTarget) : process.cwd();
  if (fs.existsSync(t) && fs.statSync(t).isFile() && t.endsWith(".spl")) {
    return { mode: "file", filePath: t };
  }
  if (fs.existsSync(t) && fs.statSync(t).isDirectory() && fs.existsSync(path.join(t, "spl.toml"))) {
    return { mode: "package", rootDir: t };
  }
  const found = findPackageRoot(t);
  if (found) return { mode: "package", rootDir: found };
  if (fs.existsSync(t) && fs.statSync(t).isFile()) {
    return { mode: "file", filePath: t };
  }
  throw new Error(`No SPL package (spl.toml) or .spl file found at '${rawTarget ?? "."}'`);
}

function formatJsonResult(val: unknown): string {
  return JSON.stringify(val, (_k, v) => (typeof v === "bigint" ? `${v}n` : v), 2);
}

function isResultErr(val: unknown): boolean {
  if (isEnumTag(val, "Result", "Err")) return true;
  if (typeof val === "object" && val !== null && (val as Record<string, unknown>).tag === "Err") return true;
  return false;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }
  if (cmd === "-v" || cmd === "--version") {
    console.log(VERSION);
    return;
  }

  try {
    switch (cmd) {
      case "init": {
        const dir = getPositionalTarget(argv) ?? process.cwd();
        const kind = argv.includes("--lib") ? "lib" : "app";
        const name = getFlag(argv, "--name");
        const force = argv.includes("--force");
        const res = scaffoldPackage(dir, { kind, name, force });
        console.log(`Initialized SPL ${kind} package:\n  ${res.manifestPath}\n  ${res.entryPath}`);
        return;
      }

      case "install":
      case "update": {
        const target = resolveTarget(getPositionalTarget(argv));
        if (target.mode !== "package") {
          throw new Error(`'spl ${cmd}' requires a package directory with spl.toml`);
        }
        const frozen = cmd === "install" && argv.includes("--frozen");
        const linked = await linkAndCheckPackage(target.rootDir, { frozen });
        const audit = auditLinkedPackage(linked);
        const lock = buildLockfileFromAudit(linked, audit);
        const lockPath = path.join(target.rootDir, "spl.lock");
        if (!frozen) {
          fs.writeFileSync(lockPath, serializeLockfile(lock), "utf8");
        }
        console.log(
          `${cmd === "install" ? "Installed" : "Updated"} ${lock.packages.length} dependency(ies) -> ${lockPath}`
        );
        if (cmd === "update" && audit.diffs.some((d) => d.changed)) {
          console.log(formatAuditTree(audit, true));
        }
        return;
      }

      case "check": {
        const target = resolveTarget(getPositionalTarget(argv));
        const noTests = argv.includes("--no-tests");
        const allTests = argv.includes("--all-tests");
        const frozen = argv.includes("--frozen");
        const timeoutFlag = getFlag(argv, "--timeout");
        const targetKind = getFlag(argv, "--target") ?? "js";
        if (targetKind !== "js" && targetKind !== "wasm-gc") {
          throw new Error(`Unknown --target '${targetKind}'; expected 'js' or 'wasm-gc'`);
        }

        if (target.mode === "file") {
          const source = fs.readFileSync(target.filePath, "utf8");
          const checked = check(source);
          if (!noTests && checked.tests.length > 0) {
            const timeoutMs = timeoutFlag ? Number(timeoutFlag) : 5000;
            const runner = targetKind === "wasm-gc" ? runSplTestsWasm : runSplTests;
            const results = await runner(source, createDeniedTestFx(), timeoutMs);
            const failed = results.filter((r) => !r.passed);
            if (failed.length > 0) {
              for (const f of failed) console.error(`FAIL ${f.name}: ${f.error}`);
              process.exit(1);
            }
            console.log(`OK (${checked.moduleName}): ${checked.functions.size} fn(s), ${results.length}/${results.length} test(s) passed`);
          } else {
            console.log(`OK (${checked.moduleName}): ${checked.functions.size} fn(s), ${checked.tests.length} test(s)`);
          }
          return;
        }

        const loaded =
          targetKind === "wasm-gc"
            ? await compileAndLoadPackageWasm(target.rootDir, { frozen })
            : await compileAndLoadPackage(target.rootDir, { frozen });
        const timeoutMs = timeoutFlag ? Number(timeoutFlag) : loaded.linked.graph.root.manifest?.testTimeoutMs ?? 5000;
        const selectedTests = allTests ? loaded.tests : loaded.tests.filter((t) => t.isRootPkg);
        let passed = 0;
        let failed = 0;

        if (!noTests) {
          for (const t of selectedTests) {
            try {
              await runTestWithTimeout(t.run, createDeniedTestFx(), timeoutMs);
              passed++;
            } catch (err) {
              failed++;
              console.error(`FAIL ${t.name}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }

        if (failed > 0) {
          console.error(`Check failed: ${passed}/${selectedTests.length} test(s) passed`);
          process.exit(1);
        }
        console.log(
          `OK (${loaded.linked.graph.root.name}): ${loaded.linked.modules.length} module(s), ${
            noTests ? "tests skipped" : `${passed}/${selectedTests.length} test(s) passed`
          }`
        );
        return;
      }

      case "test": {
        const target = resolveTarget(getPositionalTarget(argv));
        const filter = getFlag(argv, "--filter");
        const allTests = argv.includes("--all") || argv.includes("--all-tests");
        const timeoutFlag = getFlag(argv, "--timeout");
        const targetKind = getFlag(argv, "--target") ?? "js";
        if (targetKind !== "js" && targetKind !== "wasm-gc") {
          throw new Error(`Unknown --target '${targetKind}'; expected 'js' or 'wasm-gc'`);
        }

        if (target.mode === "file") {
          const source = fs.readFileSync(target.filePath, "utf8");
          const timeoutMs = timeoutFlag ? Number(timeoutFlag) : 5000;
          const runner = targetKind === "wasm-gc" ? runSplTestsWasm : runSplTests;
          const results = (await runner(source, createDeniedTestFx(), timeoutMs)).filter(
            (r) => !filter || r.name.includes(filter)
          );
          let failed = 0;
          for (const r of results) {
            if (r.passed) console.log(`PASS ${r.name}`);
            else {
              failed++;
              console.error(`FAIL ${r.name}: ${r.error}`);
            }
          }
          console.log(`\n${results.length - failed}/${results.length} tests passed`);
          if (failed > 0) process.exit(1);
          return;
        }

        const loaded =
          targetKind === "wasm-gc"
            ? await compileAndLoadPackageWasm(target.rootDir)
            : await compileAndLoadPackage(target.rootDir);
        const timeoutMs = timeoutFlag ? Number(timeoutFlag) : loaded.linked.graph.root.manifest?.testTimeoutMs ?? 5000;
        const selected = (allTests ? loaded.tests : loaded.tests.filter((t) => t.isRootPkg)).filter(
          (t) => !filter || t.name.includes(filter)
        );
        let failed = 0;
        for (const t of selected) {
          try {
            await runTestWithTimeout(t.run, createDeniedTestFx(), timeoutMs);
            console.log(`PASS ${t.name}`);
          } catch (err) {
            failed++;
            console.error(`FAIL ${t.name}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        console.log(`\n${selected.length - failed}/${selected.length} tests passed`);
        if (failed > 0) process.exit(1);
        return;
      }

      case "build": {
        const target = resolveTarget(getPositionalTarget(argv));
        const targetKind = getFlag(argv, "--target") ?? "js";
        if (targetKind !== "js" && targetKind !== "wasm-gc") {
          throw new Error(`Unknown --target '${targetKind}'; expected 'js' or 'wasm-gc'`);
        }
        const runtimeImport =
          getFlag(argv, "--runtime") ?? (targetKind === "wasm-gc" ? "spl-lang/wasm-runtime" : "spl-lang/runtime");

        if (target.mode === "file") {
          const outDir = path.resolve(getFlag(argv, "--out") ?? "dist-spl");
          const source = fs.readFileSync(target.filePath, "utf8");
          const stem = path.basename(target.filePath, path.extname(target.filePath));
          fs.mkdirSync(outDir, { recursive: true });
          if (targetKind === "wasm-gc") {
            const { wasm, loaderJs, dts, effectsManifest } = compileWasm(source, { runtimeImport });
            const wasmOut = path.join(outDir, `${stem}.wasm`);
            const loaderOut = path.join(outDir, `${stem}.wasm.mjs`);
            const dtsOut = path.join(outDir, `${stem}.d.ts`);
            const effOut = path.join(outDir, `${stem}.effects.json`);
            fs.writeFileSync(wasmOut, wasm);
            fs.writeFileSync(loaderOut, loaderJs, "utf8");
            fs.writeFileSync(dtsOut, dts, "utf8");
            fs.writeFileSync(effOut, JSON.stringify(effectsManifest, null, 2), "utf8");
            console.log(`Built (wasm-gc):\n  ${wasmOut}\n  ${loaderOut}\n  ${dtsOut}\n  ${effOut}`);
            return;
          }
          const { js, dts, effectsManifest } = compile(source, { runtimeImport });
          const jsOut = path.join(outDir, `${stem}.js`);
          const dtsOut = path.join(outDir, `${stem}.d.ts`);
          const effOut = path.join(outDir, `${stem}.effects.json`);
          fs.writeFileSync(jsOut, js, "utf8");
          fs.writeFileSync(dtsOut, dts, "utf8");
          fs.writeFileSync(effOut, JSON.stringify(effectsManifest, null, 2), "utf8");
          console.log(`Built:\n  ${jsOut}\n  ${dtsOut}\n  ${effOut}`);
          return;
        }

        const outDir = path.resolve(getFlag(argv, "--out") ?? path.join(target.rootDir, "dist"));
        fs.mkdirSync(outDir, { recursive: true });
        if (targetKind === "wasm-gc") {
          const loaded = await compileAndLoadPackageWasm(target.rootDir, { runtimeImport });
          const stem = loaded.linked.graph.root.name.replace(/[^A-Za-z0-9_-]/g, "_");
          const wasmOut = path.join(outDir, `${stem}.wasm`);
          const loaderOut = path.join(outDir, `${stem}.wasm.mjs`);
          const dtsOut = path.join(outDir, `${stem}.d.ts`);
          const effOut = path.join(outDir, `${stem}.effects.json`);
          fs.writeFileSync(wasmOut, loaded.compiled.wasm);
          fs.writeFileSync(loaderOut, loaded.compiled.loaderJs, "utf8");
          fs.writeFileSync(dtsOut, loaded.compiled.dts, "utf8");
          fs.writeFileSync(effOut, JSON.stringify(loaded.compiled.effectsManifest, null, 2), "utf8");
          console.log(
            `Built package '${loaded.linked.graph.root.name}' (wasm-gc):\n  ${wasmOut}\n  ${loaderOut}\n  ${dtsOut}\n  ${effOut}`
          );
          return;
        }

        const loaded = await compileAndLoadPackage(target.rootDir, { runtimeImport });
        const stem = loaded.linked.graph.root.name.replace(/[^A-Za-z0-9_-]/g, "_");
        const jsOut = path.join(outDir, `${stem}.js`);
        const dtsOut = path.join(outDir, `${stem}.d.ts`);
        const effOut = path.join(outDir, `${stem}.effects.json`);
        fs.writeFileSync(jsOut, loaded.compiled.js, "utf8");
        fs.writeFileSync(dtsOut, loaded.compiled.dts, "utf8");
        fs.writeFileSync(effOut, JSON.stringify(loaded.compiled.effectsManifest, null, 2), "utf8");
        console.log(`Built package '${loaded.linked.graph.root.name}':\n  ${jsOut}\n  ${dtsOut}\n  ${effOut}`);
        return;
      }

      case "run": {
        const target = resolveTarget(getPositionalTarget(argv));
        const fnFlag = getFlag(argv, "--fn");
        const fnName = fnFlag ?? "main";
        const rawArgs = getFlag(argv, "--args");
        const args = rawArgs ? (JSON.parse(rawArgs) as unknown[]) : [];
        const targetKind = getFlag(argv, "--target") ?? "js";
        if (targetKind !== "js" && targetKind !== "wasm-gc") {
          throw new Error(`Unknown --target '${targetKind}'; expected 'js' or 'wasm-gc'`);
        }

        if (target.mode === "file") {
          const source = fs.readFileSync(target.filePath, "utf8");
          const mod = targetKind === "wasm-gc" ? await compileAndLoadWasm(source) : compileAndLoad(source);
          const fn = mod.exports[fnName] ?? mod.internal[fnName];
          if (!fn) {
            console.error(`Function '${fnName}' not found in '${target.filePath}'`);
            process.exit(1);
          }
          const res = mod.exports[fnName] ? await fn(...args) : await fn(...args, createDefaultFx());
          console.log(formatJsonResult(res));
          if (isResultErr(res)) process.exit(1);
          return;
        }

        const loaded =
          targetKind === "wasm-gc"
            ? await compileAndLoadPackageWasm(target.rootDir)
            : await compileAndLoadPackage(target.rootDir);
        const rootPkg = loaded.linked.graph.root;
        if (rootPkg.kind === "lib" && !fnFlag) {
          console.error(
            `Package '${rootPkg.name}' is a library (kind = "lib") and is not runnable; use 'spl test', 'spl check', or 'spl run --fn <name>' (§2.1, §6)`
          );
          process.exit(1);
        }
        const fn = loaded.exports[fnName] ?? loaded.internal[fnName];
        if (!fn) {
          console.error(`Function '${fnName}' not found in package '${rootPkg.name}'`);
          process.exit(1);
        }
        const res = loaded.exports[fnName] ? await fn(...args) : await fn(...args, loaded.defaultFx);
        console.log(formatJsonResult(res));
        if (isResultErr(res)) process.exit(1);
        return;
      }

      case "audit": {
        const target = resolveTarget(getPositionalTarget(argv));
        const showDiff = argv.includes("--diff");
        const asJson = argv.includes("--json");
        const deniedEffects = getMultiFlag(argv, "--deny");

        if (target.mode === "file") {
          const source = fs.readFileSync(target.filePath, "utf8");
          const { checked, effectsManifest } = compile(source);
          const allEffects = Array.from(
            new Set(Object.values(effectsManifest).flatMap((m) => m.effects))
          ).sort();
          if (asJson) {
            console.log(JSON.stringify({ module: checked.moduleName, allEffects, functions: effectsManifest }, null, 2));
          } else {
            console.log(`Effect Audit (${checked.moduleName}): ${allEffects.length ? allEffects.join(", ") : "(pure)"}`);
            for (const [fn, info] of Object.entries(effectsManifest)) {
              console.log(`  ${info.isPub ? "pub " : ""}fn ${fn} [${info.effects.length ? info.effects.join(", ") : "pure"}]`);
            }
          }
          const violated = deniedEffects.filter((d) => allEffects.includes(d));
          if (violated.length > 0) {
            console.error(`Denied effect(s) detected: ${violated.join(", ")}`);
            process.exit(1);
          }
          return;
        }

        const linked = await linkAndCheckPackage(target.rootDir, { skipTestChecks: true });
        const report = auditLinkedPackage(linked);
        if (asJson) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatAuditTree(report, showDiff));
        }
        const violated = deniedEffects.filter((d) => report.allEffects.includes(d));
        if (violated.length > 0) {
          console.error(`Denied effect(s) detected: ${violated.join(", ")}`);
          process.exit(1);
        }
        return;
      }

      case "context": {
        const rawTarget = getPositionalTarget(argv) ?? process.cwd();
        const depsOnly = argv.includes("--deps-only");
        const asJson = argv.includes("--json");
        const maxBytesFlag = getFlag(argv, "--max-bytes");
        const maxBytes = maxBytesFlag ? Number(maxBytesFlag) : undefined;
        const ctx = await generateLlmContext(rawTarget, { depsOnly, maxBytes });
        if (asJson) {
          console.log(JSON.stringify(ctx, null, 2));
        } else {
          console.log(ctx.markdown);
        }
        return;
      }

      case "inspect": {
        const target = resolveTarget(getPositionalTarget(argv));
        const asJson = argv.includes("--json");

        if (target.mode === "package") {
          const linked = await linkAndCheckPackage(target.rootDir, { skipTestChecks: true });
          const { checked } = linked;
          const report = {
            package: linked.graph.root.name,
            kind: linked.graph.root.kind,
            modules: linked.modules.map((m) => m.modulePath),
            dependencies: Array.from(linked.graph.packages.values())
              .filter((p) => p.name !== linked.graph.root.name)
              .map((p) => ({ name: p.name, lang: p.lang, source: p.source })),
            tests: checked.tests.map((t) => t.name),
          };
          if (asJson) console.log(JSON.stringify(report, null, 2));
          else {
            console.log(`Package: ${report.package} (${report.kind})`);
            console.log(`Modules: ${report.modules.join(", ")}`);
            console.log(`Dependencies: ${report.dependencies.map((d) => `${d.name} (${d.lang})`).join(", ") || "(none)"}`);
          }
          return;
        }

        const source = fs.readFileSync(target.filePath, "utf8");
        const { checked, effectsManifest } = compile(source);
        const report = {
          module: checked.moduleName,
          structs: Array.from(checked.structs.keys()),
          enums: Array.from(checked.enums.keys()).filter((n) => !["Option", "Result", "Ordering"].includes(n)),
          traits: Array.from(checked.traits.keys()),
          functions: Object.fromEntries(
            Array.from(checked.functions.entries()).map(([name, info]) => [
              name,
              {
                params: info.params.map((p) => `${p.name}: ${formatTy(checked.solver.resolvePositive(p.type))}`),
                returnType: formatTy(checked.solver.resolvePositive(info.retType)),
                ...effectsManifest[name],
              },
            ])
          ),
          tests: checked.tests.map((t) => t.name),
        };
        if (asJson) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(`Module: ${report.module}`);
          for (const [name, fn] of Object.entries(report.functions)) {
            const eff = fn.effects.length ? ` -[${fn.effects.join(", ")}]->` : " ->";
            console.log(`  ${fn.isPub ? "pub " : ""}fn ${name}(${fn.params.join(", ")})${eff} ${fn.returnType}${fn.isAsync ? " [async]" : ""}`);
          }
        }
        return;
      }

      case "verify": {
        const target = resolveTarget(getPositionalTarget(argv));
        const modeRaw = getFlag(argv, "--mode") ?? "deductive";
        if (modeRaw !== "deductive" && modeRaw !== "bounded") {
          throw new Error(`Unsupported --mode '${modeRaw}'. Expected 'deductive' or 'bounded'.`);
        }
        const bound = Number(getFlag(argv, "--bound") ?? "8");
        const fnFilter = getFlag(argv, "--fn");
        const solver = getFlag(argv, "--solver");
        const timeoutMs = Number(getFlag(argv, "--timeout-ms") ?? "5000");
        const rlimit = Number(getFlag(argv, "--rlimit") ?? "1000000");
        const checkTraps = argv.includes("--check-traps") || !argv.includes("--no-check-traps");
        const checkTermination = argv.includes("--check-termination");
        const strict = argv.includes("--strict");
        const emitSmtDir = getFlag(argv, "--emit-smt");
        const emitTest = argv.includes("--emit-test");
        const asJson = argv.includes("--json");
        const frozen = argv.includes("--frozen");

        const checked =
          target.mode === "package"
            ? (await linkAndCheckPackage(target.rootDir, { frozen })).checked
            : check(fs.readFileSync(target.filePath, "utf8"));

        const report = verifyProgram(checked, {
          mode: modeRaw,
          bound,
          fnFilter,
          solver,
          timeoutMs,
          rlimit,
          checkTraps,
          checkTermination,
          strict,
          emitSmtDir,
          emitTest,
        });

        if (asJson) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatVerifyReport(report));
        }
        if (!report.ok) process.exit(1);
        return;
      }

      default:
        console.error(`Unknown command '${cmd}'`);
        printHelp();
        process.exit(1);
    }
  } catch (err) {
    if (err instanceof SplCompileError) {
      console.error(err.message);
      process.exit(1);
    }
    if (err instanceof SplTrap) {
      console.error(err.message);
      process.exit(1);
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

function isDirectEntry(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(arg1));
    if (process.platform === "win32") {
      return selfPath.toLowerCase() === entryPath.toLowerCase();
    }
    return selfPath === entryPath;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(arg1)).href;
  }
}

if (isDirectEntry()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
