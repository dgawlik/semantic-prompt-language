import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { SplCompileError } from "./ast.js";
import { TomlTable, TomlValue, formatTomlScalar, parseToml } from "./toml.js";
import { ZipExtractLimits, extractZipSafe } from "./zip.js";

export type PackageKind = "app" | "lib";
export type PackageLang = "spl" | "ts" | "js";

export interface DepSpec {
  name: string;
  path?: string;
  github?: string;
  ref?: string;
  zip?: string;
  sha256?: string;
  subdir?: string;
  lang?: PackageLang;
}

export interface SplManifest {
  name: string;
  version: string;
  kind: PackageKind;
  entry: string;
  testTimeoutMs: number;
  dependencies: Record<string, DepSpec>;
  manifestPath: string;
  rootDir: string;
}

export interface LockPackageEntry {
  name: string;
  lang: PackageLang;
  source: string;
  ref?: string;
  commit_sha?: string;
  source_sha256: string;
  effects: string[];
  effects_sha256: string;
}

export interface SplLockfile {
  lockfile_version: number;
  packages: LockPackageEntry[];
}

export interface ResolvedPackage {
  name: string;
  version: string;
  kind: PackageKind;
  lang: PackageLang;
  rootDir: string;
  entryFile?: string;
  source: string;
  ref?: string;
  commitSha?: string;
  sourceSha256: string;
  manifest?: SplManifest;
  dependencies: Record<string, string>; // logical dep name -> resolved package name
}

export interface ResolvedPackageGraph {
  root: ResolvedPackage;
  packages: Map<string, ResolvedPackage>;
  order: string[]; // topological dependency-first order
}

export interface GitHubFetchResult {
  dir: string;
  commitSha: string;
}

export interface ResolveOptions {
  cacheDir?: string;
  frozen?: boolean;
  existingLock?: SplLockfile;
  zipLimits?: ZipExtractLimits;
  /** Optional hook for deterministic offline GitHub resolution in tests or custom hosts. */
  githubFetcher?: (repo: string, ref: string, cacheDir: string) => Promise<GitHubFetchResult> | GitHubFetchResult;
  /** Optional hook for deterministic HTTP zip fetching in tests. */
  zipDownloader?: (url: string) => Promise<Buffer> | Buffer;
}

export function getDefaultCacheDir(): string {
  return process.env.SPL_CACHE_DIR
    ? path.resolve(process.env.SPL_CACHE_DIR)
    : path.join(os.homedir(), ".spl", "cache");
}

export function findPackageRoot(startPath: string): string | undefined {
  let cur = path.resolve(startPath);
  if (fs.existsSync(cur) && fs.statSync(cur).isFile()) {
    cur = path.dirname(cur);
  }
  while (true) {
    if (fs.existsSync(path.join(cur, "spl.toml"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

export function parseManifest(tomlText: string, manifestPath: string): SplManifest {
  const raw = parseToml(tomlText);
  const pkg = raw.package as TomlTable | undefined;
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
    throw new SplCompileError([{ code: "E_MANIFEST", message: `Missing [package] section in '${manifestPath}'` }]);
  }
  const name = typeof pkg.name === "string" && pkg.name.trim() ? pkg.name.trim() : "";
  if (!name) {
    throw new SplCompileError([{ code: "E_MANIFEST", message: `Missing [package].name in '${manifestPath}'` }]);
  }
  const version = typeof pkg.version === "string" ? pkg.version : "0.1.0";
  const rawKind = typeof pkg.kind === "string" ? pkg.kind : "app";
  if (rawKind !== "app" && rawKind !== "lib") {
    throw new SplCompileError([
      { code: "E_MANIFEST", message: `Invalid [package].kind '${rawKind}' in '${manifestPath}' (expected "app" or "lib")` },
    ]);
  }
  const entry =
    typeof pkg.entry === "string" && pkg.entry.trim()
      ? pkg.entry.trim()
      : rawKind === "app"
        ? "src/main.spl"
        : "src/lib.spl";

  const testSec = raw.test as TomlTable | undefined;
  const testTimeoutMs =
    testSec && typeof testSec.timeout_ms === "number" && testSec.timeout_ms > 0 ? testSec.timeout_ms : 5000;

  const dependencies: Record<string, DepSpec> = {};
  const depsSec = raw.dependencies as TomlTable | undefined;
  if (depsSec && typeof depsSec === "object" && !Array.isArray(depsSec)) {
    for (const [depName, specVal] of Object.entries(depsSec)) {
      if (typeof specVal !== "object" || specVal === null || Array.isArray(specVal)) {
        throw new SplCompileError([
          { code: "E_MANIFEST", message: `Dependency '${depName}' must be a table in '${manifestPath}'` },
        ]);
      }
      const st = specVal as TomlTable;
      const spec: DepSpec = {
        name: depName,
        path: typeof st.path === "string" ? st.path : undefined,
        github: typeof st.github === "string" ? st.github : undefined,
        ref: typeof st.ref === "string" ? st.ref : undefined,
        zip: typeof st.zip === "string" ? st.zip : undefined,
        sha256: typeof st.sha256 === "string" ? st.sha256 : undefined,
        subdir: typeof st.subdir === "string" ? st.subdir : undefined,
        lang: st.lang === "spl" || st.lang === "ts" || st.lang === "js" ? st.lang : undefined,
      };
      const kinds = [spec.path, spec.github, spec.zip].filter(Boolean).length;
      if (kinds !== 1) {
        throw new SplCompileError([
          {
            code: "E_MANIFEST",
            message: `Dependency '${depName}' must specify exactly one of 'path', 'github', or 'zip' in '${manifestPath}'`,
          },
        ]);
      }
      dependencies[depName] = spec;
    }
  }

  return {
    name,
    version,
    kind: rawKind,
    entry,
    testTimeoutMs,
    dependencies,
    manifestPath: path.resolve(manifestPath),
    rootDir: path.dirname(path.resolve(manifestPath)),
  };
}

export function loadManifest(pkgDir: string): SplManifest {
  const mPath = path.join(path.resolve(pkgDir), "spl.toml");
  if (!fs.existsSync(mPath)) {
    throw new SplCompileError([{ code: "E_MANIFEST", message: `Manifest not found: '${mPath}'` }]);
  }
  return parseManifest(fs.readFileSync(mPath, "utf8"), mPath);
}

const IGNORED_HASH_DIRS = new Set([".git", "node_modules", "dist", ".spl"]);

export function assertNoEscapingSymlinks(rootDir: string): void {
  const realRoot = fs.realpathSync(rootDir);
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_HASH_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        const targetReal = fs.realpathSync(full);
        if (targetReal !== realRoot && !targetReal.startsWith(realRoot + path.sep)) {
          throw new SplCompileError([
            {
              code: "E_UNSAFE_SYMLINK",
              message: `Symlink '${full}' escapes package root '${realRoot}' (§3.2)`,
            },
          ]);
        }
      } else if (stat.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(rootDir);
}

export function computeSourceSha256(rootDir: string): string {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_HASH_DIRS.has(ent.name) || ent.name === "spl.lock") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) files.push(full);
    }
  };
  walk(rootDir);
  files.sort((a, b) => path.relative(rootDir, a).replace(/\\/g, "/").localeCompare(path.relative(rootDir, b).replace(/\\/g, "/")));

  const hash = crypto.createHash("sha256");
  for (const f of files) {
    const rel = path.relative(rootDir, f).replace(/\\/g, "/");
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(f));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function computeEffectsSha256(effects: Iterable<string>): string {
  const sorted = Array.from(new Set(effects)).sort();
  return crypto.createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

export function detectPackageLang(pkgDir: string, explicit?: PackageLang): PackageLang {
  if (explicit) return explicit;
  if (fs.existsSync(path.join(pkgDir, "spl.toml"))) return "spl";
  const entries = fs.readdirSync(pkgDir);
  if (entries.some((e) => e.endsWith(".d.ts") || e.endsWith(".ts"))) return "ts";
  if (entries.includes("package.json")) {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
      if (pj.types || pj.typings) return "ts";
      if (typeof pj.main === "string" && pj.main.endsWith(".ts")) return "ts";
      return "js";
    } catch {
      return "js";
    }
  }
  if (entries.some((e) => e.endsWith(".js") || e.endsWith(".mjs"))) return "js";
  // Check src/ subdir for .ts/.js
  const srcDir = path.join(pkgDir, "src");
  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    const srcEntries = fs.readdirSync(srcDir);
    if (srcEntries.some((e) => e.endsWith(".d.ts") || e.endsWith(".ts"))) return "ts";
    if (srcEntries.some((e) => e.endsWith(".js") || e.endsWith(".mjs"))) return "js";
  }
  throw new SplCompileError([
    {
      code: "E_INVALID_PACKAGE",
      message: `Directory '${pkgDir}' is neither an SPL package (no spl.toml) nor a JS/TS package (§2.2)`,
    },
  ]);
}

function resolveSubdir(baseDir: string, subdir?: string): string {
  if (!subdir) return baseDir;
  const cleaned = subdir.replace(/\\/g, "/");
  if (cleaned.startsWith("/") || cleaned.split("/").includes("..")) {
    throw new SplCompileError([{ code: "E_UNSAFE_ARCHIVE", message: `Invalid dependency subdir '${subdir}'` }]);
  }
  const target = path.resolve(baseDir, cleaned);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new SplCompileError([{ code: "E_MANIFEST", message: `Dependency subdir '${subdir}' not found in '${baseDir}'` }]);
  }
  return target;
}

async function fetchRemoteZip(urlStr: string, downloader?: (url: string) => Promise<Buffer> | Buffer): Promise<Buffer> {
  const u = new URL(urlStr);
  if (u.protocol === "http:") {
    if (u.hostname !== "localhost" && u.hostname !== "127.0.0.1") {
      throw new SplCompileError([
        {
          code: "E_UNSAFE_TRANSPORT",
          message: `Plain HTTP zip URL '${urlStr}' is forbidden; use HTTPS (§3.2)`,
        },
      ]);
    }
  } else if (u.protocol !== "https:") {
    throw new SplCompileError([
      { code: "E_UNSAFE_TRANSPORT", message: `Unsupported zip URL protocol '${u.protocol}'` },
    ]);
  }
  if (downloader) return Buffer.from(await downloader(urlStr));
  const res = await fetch(urlStr);
  if (!res.ok) {
    throw new SplCompileError([
      { code: "E_FETCH", message: `Failed to download zip '${urlStr}': HTTP ${res.status}` },
    ]);
  }
  return Buffer.from(await res.arrayBuffer());
}

function defaultGithubFetch(repo: string, ref: string, cacheDir: string): GitHubFetchResult {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new SplCompileError([{ code: "E_MANIFEST", message: `Invalid GitHub repo specifier '${repo}'` }]);
  }
  const safeRepo = repo.replace("/", "__");
  const safeRef = ref.replace(/[^A-Za-z0-9_.-]/g, "_");
  const tmpDir = path.join(cacheDir, "github", `${safeRepo}__${safeRef}`);
  if (!fs.existsSync(path.join(tmpDir, ".git"))) {
    fs.mkdirSync(path.dirname(tmpDir), { recursive: true });
    execFileSync("git", ["clone", "--depth", "1", "--branch", ref, `https://github.com/${repo}.git`, tmpDir], {
      stdio: "pipe",
    });
  }
  const commitSha = execFileSync("git", ["-C", tmpDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const pinnedDir = path.join(cacheDir, "github", safeRepo, commitSha);
  if (!fs.existsSync(pinnedDir)) {
    fs.mkdirSync(path.dirname(pinnedDir), { recursive: true });
    fs.cpSync(tmpDir, pinnedDir, { recursive: true });
  }
  return { dir: pinnedDir, commitSha };
}

export async function resolvePackageGraph(
  rootDir: string,
  options: ResolveOptions = {}
): Promise<ResolvedPackageGraph> {
  const absRoot = path.resolve(rootDir);
  const rootManifest = loadManifest(absRoot);
  const cacheDir = options.cacheDir ? path.resolve(options.cacheDir) : getDefaultCacheDir();
  const lockByName = new Map<string, LockPackageEntry>();
  if (options.existingLock) {
    for (const entry of options.existingLock.packages) lockByName.set(entry.name, entry);
  } else if (options.frozen) {
    const lockPath = path.join(absRoot, "spl.lock");
    if (!fs.existsSync(lockPath)) {
      throw new SplCompileError([{ code: "E_LOCK_MISSING", message: `spl.lock is required in --frozen mode (§3.3)` }]);
    }
    const parsed = parseLockfile(fs.readFileSync(lockPath, "utf8"));
    for (const entry of parsed.packages) lockByName.set(entry.name, entry);
  }

  const packages = new Map<string, ResolvedPackage>();
  const visiting = new Set<string>();
  const order: string[] = [];

  const resolveDepLocation = async (
    dep: DepSpec,
    parentDir: string
  ): Promise<{ dir: string; source: string; ref?: string; commitSha?: string }> => {
    if (dep.path) {
      const target = path.resolve(parentDir, dep.path);
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        throw new SplCompileError([
          { code: "E_DEP_NOT_FOUND", message: `Dependency '${dep.name}' folder not found: '${target}'` },
        ]);
      }
      assertNoEscapingSymlinks(target);
      return { dir: resolveSubdir(target, dep.subdir), source: `path:${dep.path}` };
    }

    if (dep.zip) {
      let zipBytes: Buffer;
      const isUrl = /^https?:\/\//i.test(dep.zip);
      if (isUrl) {
        zipBytes = await fetchRemoteZip(dep.zip, options.zipDownloader);
      } else {
        const localZip = path.resolve(parentDir, dep.zip);
        if (!fs.existsSync(localZip)) {
          throw new SplCompileError([
            { code: "E_DEP_NOT_FOUND", message: `Dependency '${dep.name}' zip not found: '${localZip}'` },
          ]);
        }
        zipBytes = fs.readFileSync(localZip);
      }
      const actualZipSha = crypto.createHash("sha256").update(zipBytes).digest("hex");
      if (dep.sha256 && dep.sha256.toLowerCase() !== actualZipSha.toLowerCase()) {
        throw new SplCompileError([
          {
            code: "E_SHA256_MISMATCH",
            message: `Zip sha256 mismatch for '${dep.name}': expected ${dep.sha256}, got ${actualZipSha}`,
          },
        ]);
      }
      const extractDir = path.join(cacheDir, "zip", actualZipSha);
      if (!fs.existsSync(extractDir)) {
        extractZipSafe(zipBytes, extractDir, options.zipLimits);
      }
      // Handle single top-level wrapper folder inside zip if present
      let effectiveDir = extractDir;
      const topEntries = fs.readdirSync(extractDir);
      if (
        topEntries.length === 1 &&
        fs.statSync(path.join(extractDir, topEntries[0])).isDirectory() &&
        !fs.existsSync(path.join(extractDir, "spl.toml")) &&
        !fs.existsSync(path.join(extractDir, "package.json"))
      ) {
        effectiveDir = path.join(extractDir, topEntries[0]);
      }
      assertNoEscapingSymlinks(effectiveDir);
      return { dir: resolveSubdir(effectiveDir, dep.subdir), source: `zip:${dep.zip}` };
    }

    if (dep.github) {
      const ref = dep.ref ?? "main";
      const fetched = options.githubFetcher
        ? await options.githubFetcher(dep.github, ref, cacheDir)
        : defaultGithubFetch(dep.github, ref, cacheDir);
      assertNoEscapingSymlinks(fetched.dir);
      return {
        dir: resolveSubdir(fetched.dir, dep.subdir),
        source: `github:${dep.github}`,
        ref,
        commitSha: fetched.commitSha,
      };
    }

    throw new SplCompileError([{ code: "E_MANIFEST", message: `Invalid dependency spec for '${dep.name}'` }]);
  };

  const visitPackage = async (
    logicalName: string,
    pkgDir: string,
    source: string,
    explicitLang?: PackageLang,
    ref?: string,
    commitSha?: string,
    isRoot = false
  ): Promise<ResolvedPackage> => {
    const lang = detectPackageLang(pkgDir, explicitLang);
    const sourceSha256 = computeSourceSha256(pkgDir);

    // Single-version conflict check (§3.1)
    const existing = packages.get(logicalName);
    if (existing) {
      const sameSource = existing.sourceSha256 === sourceSha256 && existing.commitSha === commitSha;
      if (!sameSource) {
        // Allow root spl.toml to unify/override transitive pins
        if (rootManifest.dependencies[logicalName]) {
          return existing;
        }
        throw new SplCompileError([
          {
            code: "E_DEP_CONFLICT",
            message: `Conflicting versions for dependency '${logicalName}' (${existing.source} vs ${source}); unify by pinning '${logicalName}' in root spl.toml (§3.1)`,
          },
        ]);
      }
      return existing;
    }

    if (visiting.has(logicalName)) {
      throw new SplCompileError([
        { code: "E_IMPORT_CYCLE", message: `Circular package dependency involving '${logicalName}' (§3.1)` },
      ]);
    }
    visiting.add(logicalName);

    // Verify frozen lockfile for non-root dependencies
    if (!isRoot && options.frozen) {
      const locked = lockByName.get(logicalName);
      if (!locked) {
        throw new SplCompileError([
          { code: "E_LOCK_MISMATCH", message: `Dependency '${logicalName}' missing from spl.lock (--frozen)` },
        ]);
      }
      if (locked.source_sha256 !== sourceSha256) {
        throw new SplCompileError([
          {
            code: "E_LOCK_MISMATCH",
            message: `Source hash drift for '${logicalName}': spl.lock has ${locked.source_sha256}, found ${sourceSha256}`,
          },
        ]);
      }
      if (commitSha && locked.commit_sha && locked.commit_sha !== commitSha) {
        throw new SplCompileError([
          {
            code: "E_LOCK_MISMATCH",
            message: `Commit SHA drift for '${logicalName}': spl.lock has ${locked.commit_sha}, found ${commitSha}`,
          },
        ]);
      }
    }

    let manifest: SplManifest | undefined;
    let entryFile: string | undefined;
    let version = "0.0.0";
    let kind: PackageKind = "lib";
    const depLinks: Record<string, string> = {};

    if (lang === "spl") {
      manifest = isRoot ? rootManifest : loadManifest(pkgDir);
      version = manifest.version;
      kind = manifest.kind;
      entryFile = path.resolve(pkgDir, manifest.entry);

      for (const [depName, depSpec] of Object.entries(manifest.dependencies)) {
        // If root manifest overrides a transitive dep name, resolve using root's spec
        const effectiveSpec = !isRoot && rootManifest.dependencies[depName] ? rootManifest.dependencies[depName] : depSpec;
        const effectiveParent = !isRoot && rootManifest.dependencies[depName] ? absRoot : pkgDir;
        const loc = await resolveDepLocation(effectiveSpec, effectiveParent);
        const child = await visitPackage(depName, loc.dir, loc.source, effectiveSpec.lang, loc.ref, loc.commitSha, false);
        depLinks[depName] = child.name;
      }
    } else {
      const pjPath = path.join(pkgDir, "package.json");
      if (fs.existsSync(pjPath)) {
        try {
          const pj = JSON.parse(fs.readFileSync(pjPath, "utf8")) as Record<string, unknown>;
          if (typeof pj.version === "string") version = pj.version;
        } catch {
          // ignore malformed package.json version
        }
      }
    }

    visiting.delete(logicalName);
    const resolved: ResolvedPackage = {
      name: logicalName,
      version,
      kind,
      lang,
      rootDir: pkgDir,
      entryFile,
      source,
      ref,
      commitSha,
      sourceSha256,
      manifest,
      dependencies: depLinks,
    };
    packages.set(logicalName, resolved);
    order.push(logicalName);
    return resolved;
  };

  assertNoEscapingSymlinks(absRoot);
  const root = await visitPackage(rootManifest.name, absRoot, "root", "spl", undefined, undefined, true);
  return { root, packages, order };
}

export function parseLockfile(text: string): SplLockfile {
  const raw = parseToml(text);
  const version = typeof raw.lockfile_version === "number" ? raw.lockfile_version : 1;
  const pkgsRaw = Array.isArray(raw.package) ? raw.package : [];
  const packages: LockPackageEntry[] = pkgsRaw.map((entry) => {
    const t = entry as TomlTable;
    return {
      name: String(t.name ?? ""),
      lang: (t.lang === "ts" || t.lang === "js" ? t.lang : "spl") as PackageLang,
      source: String(t.source ?? ""),
      ref: typeof t.ref === "string" ? t.ref : undefined,
      commit_sha: typeof t.commit_sha === "string" ? t.commit_sha : undefined,
      source_sha256: String(t.source_sha256 ?? ""),
      effects: Array.isArray(t.effects) ? t.effects.map(String) : [],
      effects_sha256: String(t.effects_sha256 ?? ""),
    };
  });
  return { lockfile_version: version, packages };
}

export function serializeLockfile(lock: SplLockfile): string {
  const lines: string[] = [
    "# Auto-generated by SPL v6 — do not edit manually",
    `lockfile_version = ${lock.lockfile_version}`,
    "",
  ];
  const sorted = [...lock.packages].sort((a, b) => a.name.localeCompare(b.name));
  for (const p of sorted) {
    lines.push("[[package]]");
    lines.push(`name = ${formatTomlScalar(p.name)}`);
    lines.push(`lang = ${formatTomlScalar(p.lang)}`);
    lines.push(`source = ${formatTomlScalar(p.source)}`);
    if (p.ref) lines.push(`ref = ${formatTomlScalar(p.ref)}`);
    if (p.commit_sha) lines.push(`commit_sha = ${formatTomlScalar(p.commit_sha)}`);
    lines.push(`source_sha256 = ${formatTomlScalar(p.source_sha256)}`);
    lines.push(`effects = ${formatTomlScalar(p.effects)}`);
    lines.push(`effects_sha256 = ${formatTomlScalar(p.effects_sha256)}`);
    lines.push("");
  }
  return lines.join("\n");
}

export function scaffoldPackage(
  targetDir: string,
  options: { kind?: PackageKind; name?: string; force?: boolean } = {}
): { manifestPath: string; entryPath: string } {
  const absDir = path.resolve(targetDir);
  const kind = options.kind ?? "app";
  const name = (options.name ?? path.basename(absDir)).replace(/[^A-Za-z0-9_-]/g, "_") || "spl_pkg";
  const manifestPath = path.join(absDir, "spl.toml");
  const entryRel = kind === "app" ? "src/main.spl" : "src/lib.spl";
  const entryPath = path.join(absDir, entryRel);

  if (!options.force && fs.existsSync(manifestPath)) {
    throw new SplCompileError([{ code: "E_EXISTS", message: `spl.toml already exists at '${manifestPath}'` }]);
  }

  fs.mkdirSync(path.join(absDir, "src"), { recursive: true });
  fs.writeFileSync(
    manifestPath,
    [
      "[package]",
      `name = ${JSON.stringify(name)}`,
      `version = "0.1.0"`,
      `kind = ${JSON.stringify(kind)}`,
      `entry = ${JSON.stringify(entryRel)}`,
      "",
      "[test]",
      "timeout_ms = 5000",
      "",
      "[dependencies]",
      "",
    ].join("\n"),
    "utf8"
  );

  const starterCode =
    kind === "app"
      ? [
          `module ${name.replace(/-/g, "_")};`,
          "",
          "pub fn greet(who: string) -> string {",
          "  `Hello, ${who}!`",
          "}",
          "",
          "pub fn main() -> string {",
          '  greet("SPL v6")',
          "}",
          "",
          'test "greets properly" {',
          '  assert_eq(greet("world"), "Hello, world!");',
          "}",
          "",
        ].join("\n")
      : [
          `module ${name.replace(/-/g, "_")};`,
          "",
          "pub fn add(a: number, b: number) -> number {",
          "  a + b",
          "}",
          "",
          'test "adds two numbers" {',
          "  assert_eq(add(2, 3), 5);",
          "}",
          "",
        ].join("\n");

  fs.writeFileSync(entryPath, starterCode, "utf8");
  const gitignorePath = path.join(absDir, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, "dist/\n.spl/\n", "utf8");
  }
  return { manifestPath, entryPath };
}
