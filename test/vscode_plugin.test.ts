import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { extractZipSafe } from "../src/zip.js";

const EXT_DIR = path.resolve("vscode-spl");

function collectRegexes(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectRegexes(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const key of ["match", "begin", "end"]) {
    if (typeof obj[key] === "string") out.push(obj[key] as string);
  }
  for (const v of Object.values(obj)) collectRegexes(v, out);
}

test("vscode-spl manifest, language-configuration, snippets, and TextMate grammar are valid", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "package.json"), "utf8"));
  assert.equal(pkg.name, "spl-lang");
  assert.equal(pkg.version, "6.0.0");
  assert.equal(pkg.contributes.languages[0].id, "spl");
  assert.deepEqual(pkg.contributes.languages[0].extensions, [".spl"]);
  assert.equal(pkg.contributes.grammars[0].scopeName, "source.spl");

  const langCfg = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "language-configuration.json"), "utf8"));
  assert.equal(langCfg.comments.lineComment, "//");

  const snippets = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "snippets/spl.code-snippets.json"), "utf8"));
  assert.ok(Object.keys(snippets).length >= 8);

  const grammar = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "syntaxes/spl.tmLanguage.json"), "utf8"));
  assert.equal(grammar.scopeName, "source.spl");

  // Compile every regex in the TextMate grammar to verify zero syntax errors
  const regexes: string[] = [];
  collectRegexes(grammar, regexes);
  assert.ok(regexes.length >= 25);
  for (const rx of regexes) {
    assert.doesNotThrow(() => new RegExp(rx), `Invalid TextMate regex: ${rx}`);
  }

  // Spot-check key SPL v6 constructs match expected rules
  const repo = grammar.repository;
  assert.ok(new RegExp(repo.declarations.patterns[1].match).test("struct GameState"));
  assert.ok(new RegExp(repo.declarations.patterns[1].match).test("effect OrderRepo"));
  assert.ok(new RegExp(repo.declarations.patterns[2].match).test("fn step_ball_x"));
  assert.ok(new RegExp(repo.numbers.patterns[0].match).test("0xFFn"));
  assert.ok(new RegExp(repo.numbers.patterns[1].match).test("120n"));
  assert.ok(new RegExp(repo.effects.patterns[0].match).test("fs.read_file"));
  assert.ok(new RegExp(repo["types-and-traits"].patterns[3].match).test("Option::Some"));
  assert.ok(new RegExp(repo["effect-arrow"].begin).test("-[fs, clock]->"));
});

test("vscode-spl/install.mjs installs and uninstalls cleanly into a target extensions directory", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-vscode-inst-"));
  try {
    const installer = path.join(EXT_DIR, "install.mjs");
    execFileSync(process.execPath, [installer, "--target", tmp], { encoding: "utf8" });

    const installedDir = path.join(tmp, "spl-lang.spl-lang-6.0.0");
    assert.equal(fs.existsSync(path.join(installedDir, "package.json")), true);
    assert.equal(fs.existsSync(path.join(installedDir, "syntaxes/spl.tmLanguage.json")), true);
    assert.equal(fs.existsSync(path.join(installedDir, "snippets/spl.code-snippets.json")), true);
    assert.equal(fs.existsSync(path.join(installedDir, "extension.js")), true);

    execFileSync(process.execPath, [installer, "--uninstall", "--target", tmp], { encoding: "utf8" });
    assert.equal(fs.existsSync(installedDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("vscode-spl/package.mjs builds a valid OPC .vsix package", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spl-vsix-build-"));
  try {
    const outVsix = path.join(tmp, "spl-lang-6.0.0.vsix");
    const packager = path.join(EXT_DIR, "package.mjs");
    execFileSync(process.execPath, [packager, "--out", outVsix], { encoding: "utf8" });
    assert.equal(fs.existsSync(outVsix), true);

    const extractedDir = path.join(tmp, "unpacked");
    const files = extractZipSafe(fs.readFileSync(outVsix), extractedDir);
    assert.equal(files.includes("[Content_Types].xml"), true);
    assert.equal(files.includes("extension.vsixmanifest"), true);
    assert.equal(files.includes("extension/package.json"), true);
    assert.equal(files.includes("extension/syntaxes/spl.tmLanguage.json"), true);
    assert.equal(files.includes("extension/snippets/spl.code-snippets.json"), true);
    assert.equal(files.includes("extension/extension.js"), true);

    const manifest = fs.readFileSync(path.join(extractedDir, "extension.vsixmanifest"), "utf8");
    assert.match(manifest, /Id="spl-lang"/);
    assert.match(manifest, /Version="6\.0\.0"/);
    assert.match(manifest, /Microsoft\.VisualStudio\.Code/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
