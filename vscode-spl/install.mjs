#!/usr/bin/env node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8"));
const extPrefix = `${pkg.publisher}.${pkg.name}-`;
const extFolderName = `${extPrefix}${pkg.version}`;

const args = process.argv.slice(2);
const uninstall = args.includes("--uninstall");
const dirIdx = args.indexOf("--dir");
const customDir = dirIdx !== -1 && args[dirIdx + 1] ? path.resolve(args[dirIdx + 1]) : null;

const home = os.homedir();
const candidateEditors = [
  { name: "VS Code", dir: path.join(home, ".vscode", "extensions") },
  { name: "VS Code Insiders", dir: path.join(home, ".vscode-insiders", "extensions") },
  { name: "Cursor", dir: path.join(home, ".cursor", "extensions") },
  { name: "Antigravity", dir: path.join(home, ".antigravity", "extensions") },
  { name: "Windsurf", dir: path.join(home, ".windsurf", "extensions") },
];

const targets = customDir
  ? [{ name: customDir, dir: customDir }]
  : candidateEditors.filter((e) => fs.existsSync(e.dir));

if (targets.length === 0) {
  console.error("No VS Code / Cursor / Antigravity / Windsurf extensions directory found.");
  console.error("Pass --dir <extensions-dir> to install manually.");
  process.exit(1);
}

const filesToCopy = [
  "package.json",
  "extension.js",
  "catalog-completion.js",
  "spl-completion.js",
  "language-configuration.json",
  "README.md",
  path.join("syntaxes", "spl.tmLanguage.json"),
  path.join("snippets", "spl.code-snippets.json"),
];

for (const target of targets) {
  fs.mkdirSync(target.dir, { recursive: true });
  // Remove any existing versions of spl-lang.spl-lang-*
  for (const entry of fs.readdirSync(target.dir)) {
    if (entry.startsWith(extPrefix)) {
      fs.rmSync(path.join(target.dir, entry), { recursive: true, force: true });
    }
  }
  const destDir = path.join(target.dir, extFolderName);
  if (uninstall) {
    console.log(`✓ Uninstalled ${extFolderName} from ${target.name} (${target.dir})`);
    continue;
  }
  for (const rel of filesToCopy) {
    const src = path.join(here, rel);
    const dst = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  console.log(`✓ Installed ${extFolderName} into ${target.name} (${destDir})`);
}

if (!uninstall) {
  console.log("Reload your editor window (Ctrl+Shift+P -> Developer: Reload Window) to activate SPL v5 highlighting.");
}
