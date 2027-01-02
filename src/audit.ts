import * as fs from "node:fs";
import * as path from "node:path";
import { LinkedPackageResult } from "./linker.js";
import {
  LockPackageEntry,
  PackageLang,
  SplLockfile,
  computeEffectsSha256,
  parseLockfile,
} from "./package.js";

export interface FunctionAuditNode {
  name: string;
  isPub: boolean;
  isAsync: boolean;
  effects: string[];
  usesAssume?: boolean;
}

export interface ModuleAuditNode {
  modulePath: string;
  effects: string[];
  functions: FunctionAuditNode[];
}

export interface PackageAuditNode {
  name: string;
  lang: PackageLang;
  source: string;
  effects: string[];
  effectsSha256: string;
  modules: Record<string, ModuleAuditNode>;
}

export interface EffectDiffEntry {
  pkgName: string;
  added: string[];
  removed: string[];
  changed: boolean;
}

export interface AuditReport {
  rootPackage: string;
  allEffects: string[];
  assumptions: string[];
  packages: Record<string, PackageAuditNode>;
  diffs: EffectDiffEntry[];
}

export function auditLinkedPackage(linked: LinkedPackageResult, existingLock?: SplLockfile): AuditReport {
  const pkgNodes: Record<string, PackageAuditNode> = {};
  const allEffectsSet = new Set<string>();
  const assumptions: string[] = [];

  for (const pkg of linked.graph.packages.values()) {
    pkgNodes[pkg.name] = {
      name: pkg.name,
      lang: pkg.lang,
      source: pkg.source,
      effects: [],
      effectsSha256: "",
      modules: {},
    };
  }

  const pkgEffectSets = new Map<string, Set<string>>();
  for (const pkgName of Object.keys(pkgNodes)) pkgEffectSets.set(pkgName, new Set());

  // Record JS/TS dependency FFI effects
  for (const [depName, bindings] of linked.jsBindingsByDep.entries()) {
    const pSet = pkgEffectSets.get(depName);
    const modNode: ModuleAuditNode = {
      modulePath: depName,
      effects: [...bindings.effects],
      functions: bindings.fnBindings.map((fb) => ({
        name: fb.splName,
        isPub: true,
        isAsync: fb.isAsync,
        effects: [fb.isAsync ? "ffi_async" : "ffi"],
      })),
    };
    pkgNodes[depName].modules[depName] = modNode;
    for (const e of bindings.effects) {
      pSet?.add(e);
      allEffectsSet.add(e);
    }
  }

  // Record SPL module & function inferred effects
  for (const [mangledName, fnInfo] of linked.checked.functions.entries()) {
    const origin = linked.symbolOrigin.get(mangledName);
    const pkgName = origin?.pkgName ?? linked.graph.root.name;
    const modPath = origin?.modulePath ?? linked.graph.root.name;
    const origName = origin?.origName ?? mangledName;
    const isPub = origin?.isPub ?? fnInfo.isPub;

    const pkgNode = pkgNodes[pkgName];
    if (!pkgNode) continue;
    if (!pkgNode.modules[modPath]) {
      pkgNode.modules[modPath] = { modulePath: modPath, effects: [], functions: [] };
    }
    const effs = Array.from(fnInfo.inferredEffects).sort();
    pkgNode.modules[modPath].functions.push({
      name: origName,
      isPub,
      isAsync: fnInfo.isAsync,
      effects: effs,
      usesAssume: fnInfo.usesAssume || undefined,
    });
    if (fnInfo.usesAssume) {
      assumptions.push(`${modPath}::${origName}`);
    }
    const pSet = pkgEffectSets.get(pkgName)!;
    for (const e of effs) {
      pSet.add(e);
      allEffectsSet.add(e);
    }
  }

  // Finalize sorted effects & digests per module/package
  for (const [pkgName, node] of Object.entries(pkgNodes)) {
    for (const modNode of Object.values(node.modules)) {
      const mSet = new Set<string>(modNode.effects);
      for (const fn of modNode.functions) fn.effects.forEach((e) => mSet.add(e));
      modNode.effects = Array.from(mSet).sort();
    }
    node.effects = Array.from(pkgEffectSets.get(pkgName) ?? []).sort();
    node.effectsSha256 = computeEffectsSha256(node.effects);
  }

  // Compute lockfile diffs (§6)
  let lock = existingLock;
  if (!lock) {
    const lockPath = path.join(linked.graph.root.rootDir, "spl.lock");
    if (fs.existsSync(lockPath)) {
      lock = parseLockfile(fs.readFileSync(lockPath, "utf8"));
    }
  }

  const diffs: EffectDiffEntry[] = [];
  if (lock) {
    const lockByName = new Map<string, LockPackageEntry>(lock.packages.map((p) => [p.name, p]));
    for (const [pkgName, node] of Object.entries(pkgNodes)) {
      if (pkgName === linked.graph.root.name) continue;
      const prev = lockByName.get(pkgName);
      const prevSet = new Set(prev?.effects ?? []);
      const curSet = new Set(node.effects);
      const added = node.effects.filter((e) => !prevSet.has(e));
      const removed = Array.from(prevSet).filter((e) => !curSet.has(e));
      diffs.push({
        pkgName,
        added,
        removed,
        changed: !prev || added.length > 0 || removed.length > 0,
      });
    }
  }

  return {
    rootPackage: linked.graph.root.name,
    allEffects: Array.from(allEffectsSet).sort(),
    assumptions: assumptions.sort(),
    packages: pkgNodes,
    diffs,
  };
}

export function buildLockfileFromAudit(linked: LinkedPackageResult, report: AuditReport): SplLockfile {
  const entries: LockPackageEntry[] = [];
  for (const pkg of linked.graph.packages.values()) {
    if (pkg.name === linked.graph.root.name) continue;
    const auditNode = report.packages[pkg.name];
    entries.push({
      name: pkg.name,
      lang: pkg.lang,
      source: pkg.source,
      ref: pkg.ref,
      commit_sha: pkg.commitSha,
      source_sha256: pkg.sourceSha256,
      effects: auditNode?.effects ?? [],
      effects_sha256: auditNode?.effectsSha256 ?? computeEffectsSha256([]),
    });
  }
  return { lockfile_version: 1, packages: entries };
}

export function formatAuditTree(report: AuditReport, showDiff = false): string {
  const lines: string[] = [
    `Effect Audit: ${report.rootPackage}`,
    `Total effects: ${report.allEffects.length > 0 ? report.allEffects.join(", ") : "(pure)"}`,
    "",
  ];

  const orderedPkgs = [
    report.packages[report.rootPackage],
    ...Object.values(report.packages)
      .filter((p) => p.name !== report.rootPackage)
      .sort((a, b) => a.name.localeCompare(b.name)),
  ].filter(Boolean);

  for (const pkg of orderedPkgs) {
    const effTag = pkg.effects.length > 0 ? `[${pkg.effects.join(", ")}]` : "[pure]";
    lines.push(`package ${pkg.name} (${pkg.lang}, ${pkg.source}) ${effTag}`);
    for (const mod of Object.values(pkg.modules)) {
      const mTag = mod.effects.length > 0 ? `[${mod.effects.join(", ")}]` : "[pure]";
      lines.push(`  module ${mod.modulePath} ${mTag}`);
      for (const fn of mod.functions) {
        const fTag = fn.effects.length > 0 ? `[${fn.effects.join(", ")}]` : "[pure]";
        const assumeTag = fn.usesAssume ? " [ASSUMPTION]" : "";
        lines.push(`    ${fn.isPub ? "pub " : ""}fn ${fn.name}${fn.isAsync ? " (async)" : ""} ${fTag}${assumeTag}`);
      }
    }
  }

  if (report.assumptions.length > 0) {
    lines.push("", `Unverified assumptions (assume): ${report.assumptions.join(", ")}`);
  }

  if (showDiff) {
    lines.push("", "Lockfile Effect Diff:");
    if (report.diffs.length === 0) {
      lines.push("  (no spl.lock found or no external dependencies)");
    } else {
      for (const d of report.diffs) {
        if (!d.changed) {
          lines.push(`  = ${d.pkgName}: unchanged`);
        } else {
          const parts: string[] = [];
          for (const a of d.added) parts.push(`+${a}`);
          for (const r of d.removed) parts.push(`-${r}`);
          lines.push(`  ! ${d.pkgName}: ${parts.length > 0 ? parts.join(" ") : "new dependency"}`);
        }
      }
    }
  }

  return lines.join("\n");
}
