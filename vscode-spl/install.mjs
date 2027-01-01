#!/usr/bin/env node
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8"));
const extFolderName = `${pkg.publisher}.${pkg.name}-${pkg.version}`;

const FILES_TO_COPY = [
  "package.json",
  "language-configuration.json",
  "extension.js",
  "README.md",
  "syntaxes/spl.tmLanguage.json",
  "snippets/spl.code-snippets.json",
];

function getFlag(argv, name) {
  const idx = argv.indexOf(name);
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
  const prefix = `${name}=`;
  const eq = argv.find((a) => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
}

function discoverExtensionRoots(explicitTarget) {
  if (explicitTarget) return [path.resolve(explicitTarget)];
  const home = os.homedir();
  const candidates = [
    path.join(home, ".vscode", "extensions"),
    path.join(home, ".vscode-insiders", "extensions"),
    path.join(home, ".cursor", "extensions"),
    path.join(home, ".antigravity", "extensions"),
  ];
  const existing = candidates.filter((d) => fs.existsSync(d));
  return existing.length > 0 ? existing : [candidates[0]];
}

function main() {
  const argv = process.argv.slice(2);
  const uninstall = argv.includes("--uninstall");
  const explicitTarget = getFlag(argv, "--target");
  const roots = discoverExtensionRoots(explicitTarget);

  for (const root of roots) {
    const dest = path.join(root, extFolderName);
    // Clean up any older spl-lang versions in the same root
    if (fs.existsSync(root)) {
      for (const entry of fs.readdirSync(root)) {
        if (entry.startsWith(`${pkg.publisher}.${pkg.name}-`) || entry.startsWith("spl-lang.spl-")) {
          fs.rmSync(path.join(root, entry), { recursive: true, force: true });
        }
      }
    }

    if (uninstall) {
      console.log(`Uninstalled SPL v6 VS Code extension from: ${root}`);
      continue;
    }

    fs.mkdirSync(dest, { recursive: true });
    for (const rel of FILES_TO_COPY) {
      const src = path.join(here, rel);
      const out = path.join(dest, rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.copyFileSync(src, out);
    }
    console.log(`Installed SPL v6 VS Code extension (${extFolderName}) -> ${dest}`);
  }

  if (!uninstall) {
    console.log("Reload your editor window (Ctrl+Shift+P -> 'Developer: Reload Window') to activate SPL syntax highlighting.");
  }
}

main();
