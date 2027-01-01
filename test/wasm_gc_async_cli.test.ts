import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  compileAndLoadPackageWasm,
  compileAndLoadWasm,
  createDeniedTestFx,
  runSplTestsWasm,
} from "../src/index.js";

const CLI = path.resolve("dist/src/cli.js");

test("Sprint 12: Zero-flag CPS async effects, with_effects mocking, ? short-circuit, async loops & dual HOFs on WasmGC", async () => {
  const src = `
    module async_wasm_demo;

    pub async effect KvStore {
      fn get(key: string) -> Option[string];
      fn put(key: string, val: string) -> Null;
    }

    pub fn apply_each[A, B](items: Array[A], f: (A) -> B) -> Array[B] {
      map(items, f)
    }

    fn read_and_wrap(path: string) -> Result[string, Error] {
      let body = fs.read_file(path)?;
      let ts = clock.now_ms();
      Ok(\`[\${ts.to[string]()}] \${body}\`)
    }

    fn sum_kv_keys(keys: Array[string]) -[KvStore]-> number {
      let total: Array[number] = [0];
      for k in keys {
        match KvStore.get(k) {
          Some(v) => {
            total.push(v.len());
          },
          None => {
            KvStore.put(k, "default");
            total.push(7);
          },
        }
      }
      let acc = 0;
      for n in total {
        acc = acc + n;
      }
      acc
    }

    pub fn main() -> Array[number] {
      apply_each([1, 2, 3], (x: number) => x * 10)
    }

    test "async fs + clock + ? short-circuit + dual sync/async map" {
      with_effects {
        fs: {
          read_file: (p: string) => if p == "/missing" { Err({ code: "ENOENT", message: "missing" }) } else { Ok(\`body(\${p})\`) },
        },
        clock: {
          now_ms: () => 1000,
        },
      } {
        assert_eq(read_and_wrap("/a.txt"), Ok("[1000] body(/a.txt)"));
        assert_eq(read_and_wrap("/missing").is_err(), true);
        let mapped = apply_each(["/a.txt", "/b.txt"], (p: string) => read_and_wrap(p));
        assert_eq(mapped.len(), 2);
        assert_eq(mapped[0], Some(Ok("[1000] body(/a.txt)")));
      }
    }

    test "async for loop and custom async KvStore effect" {
      let store = Map[string, string]();
      store.set("a", "hi");
      with_effects {
        KvStore: {
          get: (k: string) => store.get(k),
          put: (k: string, v: string) => store.set(k, v),
        },
      } {
        let s = sum_kv_keys(["a", "b", "b"]);
        // "a" -> len("hi")=2, "b" -> None -> put "default" (7), "b" -> Some("default") -> 7 => 16
        assert_eq(s, 16);
      }
    }
  `;

  const mod = await compileAndLoadWasm(src);
  assert.deepEqual(mod.exports.main(), [10, 20, 30]);

  const results = await runSplTestsWasm(src, createDeniedTestFx());
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.passed, true, `Test '${r.name}' failed: ${r.error}`);
  }
});

test("Sprint 12: Multi-module package linking + CLI spl build/run/test --target wasm-gc", async () => {
  // 1. Whole-program WasmGC compilation of examples/wasm-game (multi-module + JS/TS dep)
  const gameLoaded = await compileAndLoadPackageWasm(path.resolve("examples/wasm-game"));
  assert.equal(WebAssembly.validate(gameLoaded.compiled.wasm as BufferSource), true);
  const out = await gameLoaded.exports.main();
  assert.equal(typeof out, "string");
  assert.match(String(out), /score=10/);
  for (const t of gameLoaded.tests) {
    await t.run(createDeniedTestFx());
  }

  // 2. CLI --target wasm-gc on examples/lunar and a single file
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spl-wasm-cli-"));
  try {
    const fileBuildOut = execFileSync(
      process.execPath,
      [CLI, "build", path.resolve("examples/01_basics_and_primitives.spl"), "--target", "wasm-gc", "--out", tmpDir],
      { encoding: "utf8" }
    );
    assert.match(fileBuildOut, /Built \(wasm-gc\)/);
    assert.equal(fs.existsSync(path.join(tmpDir, "01_basics_and_primitives.wasm")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "01_basics_and_primitives.wasm.mjs")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "01_basics_and_primitives.d.ts")), true);
    assert.equal(fs.existsSync(path.join(tmpDir, "01_basics_and_primitives.effects.json")), true);

    const runOut = execFileSync(
      process.execPath,
      [CLI, "run", path.resolve("examples/01_basics_and_primitives.spl"), "--target", "wasm-gc"],
      { encoding: "utf8" }
    );
    assert.match(runOut, /sum=55/);

    const testOut = execFileSync(
      process.execPath,
      [CLI, "test", path.resolve("examples/lunar"), "--target", "wasm-gc", "--all"],
      { encoding: "utf8" }
    );
    assert.match(testOut, /4\/4 tests passed/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
