// Zero-dependency JavaScript -> WebAssembly 1.0 Pixel Shader Compiler
// Compiles pure numeric SPL-generated JS functions (`function __spl_<name>(...)`)
// directly into a spec-compliant WebAssembly (.wasm) binary with:
//   - f64 arithmetic, sqrt, abs, floor, ceil, round/nearest, comparisons, conditionals
//   - local variables, structured if/else, and inter-function calls
//   - exported linear WebAssembly.Memory framebuffer + native WASM `render_frame` loop

const WASM_F64 = 0x7c;
const WASM_I32 = 0x7f;

function encodeUleb128(val) {
  const out = [];
  let v = val >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeF64(num) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, num, true);
  return Array.from(new Uint8Array(buf));
}

function encodeStr(str) {
  const bytes = Array.from(Buffer.from(str, "utf8"));
  return [...encodeUleb128(bytes.length), ...bytes];
}

function encodeSection(id, payload) {
  return [id, ...encodeUleb128(payload.length), ...payload];
}

function encodeVec(items) {
  return [...encodeUleb128(items.length), ...items.flat()];
}

function lexJs(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let s = "";
      while (i < src.length && /[0-9.eE+-]/.test(src[i])) {
        if ((src[i] === "+" || src[i] === "-") && !/[eE]/.test(s[s.length - 1] ?? "")) break;
        s += src[i++];
      }
      tokens.push({ kind: "NUM", value: Number(s) });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let id = "";
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) id += src[i++];
      tokens.push({ kind: "ID", value: id });
      continue;
    }
    if (src.startsWith("&&", i) || src.startsWith("||", i) || src.startsWith("=>", i)) {
      tokens.push({ kind: "OP", value: src.slice(i, i + 2) });
      i += 2;
      continue;
    }
    tokens.push({ kind: "P", value: src[i++] });
  }
  tokens.push({ kind: "EOF", value: "" });
  return tokens;
}

export function extractSplJsFunctions(jsSource, targetNames) {
  const fns = [];
  const fnRe = /function\s+__spl_([A-Za-z0-9_]+)\s*\(/g;
  let match;
  while ((match = fnRe.exec(jsSource)) !== null) {
    const name = match[1];
    if (targetNames && !targetNames.includes(name)) continue;

    let pDepth = 1;
    let pos = match.index + match[0].length;
    const paramsStart = pos;
    while (pos < jsSource.length && pDepth > 0) {
      if (jsSource[pos] === "(") pDepth++;
      else if (jsSource[pos] === ")") pDepth--;
      pos++;
    }
    const rawParams = jsSource
      .slice(paramsStart, pos - 1)
      .split(",")
      .map((p) => p.split("=")[0].trim())
      .filter((p) => p && p !== "__fx");

    while (pos < jsSource.length && jsSource[pos] !== "{") pos++;
    if (jsSource[pos] !== "{") continue;
    pos++;

    let depth = 1;
    const bodyStart = pos;
    while (pos < jsSource.length && depth > 0) {
      if (jsSource[pos] === "{") depth++;
      else if (jsSource[pos] === "}") depth--;
      pos++;
    }
    const rawBody = jsSource.slice(bodyStart, pos - 1);
    fns.push({ name, params: rawParams, rawBody });
  }
  return fns;
}

/**
 * Compiles SPL-generated shader JS functions into a WebAssembly 1.0 binary with
 * exported linear memory and a native WASM `render_frame(w, h, t, phase, eclipse)` loop.
 */
export function compileSplShaderJsToWasm(jsSource, exportNames) {
  const extracted = extractSplJsFunctions(jsSource, exportNames);
  if (extracted.length === 0) {
    throw new Error("No matching __spl_* functions found in JS source to compile to WASM");
  }

  const fnIndexByName = new Map();
  extracted.forEach((f, idx) => fnIndexByName.set(`__spl_${f.name}`, idx));

  const typeEntries = [];
  const funcTypeIndices = [];
  const exportEntries = [];
  const codeBodies = [];

  for (let fnIdx = 0; fnIdx < extracted.length; fnIdx++) {
    const fn = extracted[fnIdx];
    const localIndex = new Map();
    fn.params.forEach((p, idx) => localIndex.set(p, idx));
    let extraLocals = 0;

    let innerBody = fn.rawBody.trim();
    const tryMatch = /^try\s*\{([\s\S]*)\}\s*catch\s*\([^)]*\)\s*\{[\s\S]*\}$/.exec(innerBody);
    if (tryMatch) innerBody = tryMatch[1].trim();

    const tokens = lexJs(innerBody);
    let pos = 0;
    const peek = (off = 0) => tokens[Math.min(pos + off, tokens.length - 1)];
    const eat = (val) => {
      if (peek().value === val) {
        pos++;
        return true;
      }
      return false;
    };
    const expect = (val) => {
      if (!eat(val)) {
        throw new Error(`JS->WASM parser error in '${fn.name}': expected '${val}', got '${peek().value}'`);
      }
    };

    const parseBlockStmts = (stopToken = "}") => {
      const stmts = [];
      while (peek().kind !== "EOF" && peek().value !== stopToken) {
        if (eat(";")) continue;
        if (eat("let") || eat("const")) {
          const vName = tokens[pos++].value;
          expect("=");
          const init = parseExpr();
          eat(";");
          if (!localIndex.has(vName)) {
            localIndex.set(vName, fn.params.length + extraLocals++);
          }
          stmts.push({ kind: "let", name: vName, init });
          continue;
        }
        if (eat("return")) {
          const val = parseExpr();
          eat(";");
          stmts.push({ kind: "return", val });
          continue;
        }
        if (eat("if")) {
          expect("(");
          const cond = parseExpr();
          expect(")");
          expect("{");
          const thenStmts = parseBlockStmts("}");
          expect("}");
          let elseStmts = [];
          if (eat("else")) {
            if (peek().value === "if") {
              elseStmts = parseBlockStmts(stopToken);
            } else {
              expect("{");
              elseStmts = parseBlockStmts("}");
              expect("}");
            }
          }
          stmts.push({ kind: "if", cond, thenStmts, elseStmts });
          continue;
        }
        if (peek().kind === "ID" && peek(1).value === "=") {
          const vName = tokens[pos++].value;
          expect("=");
          const val = parseExpr();
          eat(";");
          stmts.push({ kind: "set", name: vName, val });
          continue;
        }
        const e = parseExpr();
        eat(";");
        stmts.push({ kind: "expr", e });
      }
      return stmts;
    };

    const parseExpr = () => parseOr();

    const parseOr = () => {
      let left = parseAnd();
      while (eat("||")) {
        left = { kind: "or", left, right: parseAnd() };
      }
      return left;
    };

    const parseAnd = () => {
      let left = parsePrimary();
      while (eat("&&")) {
        left = { kind: "and", left, right: parsePrimary() };
      }
      return left;
    };

    const parsePrimary = () => {
      if (eat("!")) {
        return { kind: "not", operand: parsePrimary() };
      }
      if (eat("-")) {
        return { kind: "neg", operand: parsePrimary() };
      }
      if (eat("(")) {
        if (peek().value === "(" && peek(1).value === "(" && peek(2).value === ")" && peek(3).value === "=>") {
          pos += 4;
          expect("{");
          const body = parseBlockStmts("}");
          expect("}");
          expect(")");
          expect("(");
          expect(")");
          expect(")");
          return { kind: "iife", body };
        }
        if (peek().value === "(" && peek(1).value === ")" && peek(2).value === "=>") {
          pos += 3;
          expect("{");
          const body = parseBlockStmts("}");
          expect("}");
          expect(")");
          expect("(");
          expect(")");
          return { kind: "iife", body };
        }
        const inner = parseExpr();
        expect(")");
        return inner;
      }

      if (peek().kind === "NUM") {
        return { kind: "num", value: tokens[pos++].value };
      }

      if (peek().kind === "ID") {
        const id = tokens[pos++].value;
        if (id === "true") return { kind: "bool", value: 1 };
        if (id === "false") return { kind: "bool", value: 0 };
        if (id === "undefined" || id === "null") return { kind: "num", value: 0 };

        // `__rt.splAdd(...)` or `__rt.stdMath.sqrt(...)`
        if (id === "__rt" && eat(".")) {
          let helper = tokens[pos++].value;
          if (helper === "stdMath" && eat(".")) {
            helper = `stdMath.${tokens[pos++].value}`;
          }
          expect("(");
          const args = [];
          if (peek().value !== ")") {
            do {
              args.push(parseExpr());
            } while (eat(","));
          }
          expect(")");
          return { kind: "rt_call", helper, args };
        }

        if (peek().value === "(") {
          expect("(");
          const args = [];
          if (peek().value !== ")") {
            do {
              args.push(parseExpr());
            } while (eat(","));
          }
          expect(")");
          return { kind: "fn_call", callee: id, args };
        }

        return { kind: "var", name: id };
      }

      throw new Error(`JS->WASM unsupported token '${peek().value}' in '${fn.name}'`);
    };

    const stmts = parseBlockStmts("EOF");

    const isCondExpr = (e) => {
      if (e.kind === "bool" || e.kind === "and" || e.kind === "or" || e.kind === "not") return true;
      if (e.kind === "rt_call") {
        return ["splLt", "splLte", "splGt", "splGte", "splEq", "splNeq"].includes(e.helper);
      }
      return false;
    };

    const emitCond = (e, out) => {
      if (e.kind === "bool") {
        out.push(0x41, ...encodeUleb128(e.value));
        return;
      }
      if (e.kind === "and") {
        emitCond(e.left, out);
        emitCond(e.right, out);
        out.push(0x71);
        return;
      }
      if (e.kind === "or") {
        emitCond(e.left, out);
        emitCond(e.right, out);
        out.push(0x72);
        return;
      }
      if (e.kind === "not") {
        emitCond(e.operand, out);
        out.push(0x45);
        return;
      }
      if (e.kind === "rt_call") {
        emitF64(e.args[0], out);
        emitF64(e.args[1], out);
        switch (e.helper) {
          case "splEq":
            out.push(0x61);
            return;
          case "splNeq":
            out.push(0x62);
            return;
          case "splLt":
            out.push(0x63);
            return;
          case "splGt":
            out.push(0x64);
            return;
          case "splLte":
            out.push(0x65);
            return;
          case "splGte":
            out.push(0x66);
            return;
        }
      }
      emitF64(e, out);
      out.push(0x44, ...encodeF64(0), 0x62);
    };

    const emitF64 = (e, out) => {
      if (isCondExpr(e)) {
        emitCond(e, out);
        out.push(0xb8);
        return;
      }
      switch (e.kind) {
        case "num":
          out.push(0x44, ...encodeF64(e.value));
          return;
        case "var": {
          const idx = localIndex.get(e.name);
          if (idx === undefined) throw new Error(`JS->WASM unknown variable '${e.name}' in '${fn.name}'`);
          out.push(0x20, ...encodeUleb128(idx));
          return;
        }
        case "neg":
          emitF64(e.operand, out);
          out.push(0x9a);
          return;
        case "rt_call":
          if (e.helper === "splNeg") {
            emitF64(e.args[0], out);
            out.push(0x9a); // f64.neg
            return;
          }
          if (e.helper === "splAbs") {
            emitF64(e.args[0], out);
            out.push(0x99); // f64.abs
            return;
          }
          if (e.helper === "stdMath.sqrt") {
            emitF64(e.args[0], out);
            out.push(0x9f); // f64.sqrt
            return;
          }
          if (e.helper === "stdMath.floor") {
            emitF64(e.args[0], out);
            out.push(0x9c); // f64.floor
            return;
          }
          if (e.helper === "stdMath.ceil") {
            emitF64(e.args[0], out);
            out.push(0x9b); // f64.ceil
            return;
          }
          if (e.helper === "stdMath.round") {
            emitF64(e.args[0], out);
            out.push(0x9e); // f64.nearest
            return;
          }
          emitF64(e.args[0], out);
          emitF64(e.args[1], out);
          switch (e.helper) {
            case "splAdd":
              out.push(0xa0);
              return;
            case "splSub":
              out.push(0xa1);
              return;
            case "splMul":
              out.push(0xa2);
              return;
            case "splDiv":
              out.push(0xa3);
              return;
            default:
              throw new Error(`JS->WASM unsupported runtime op '${e.helper}' in '${fn.name}'`);
          }
        case "fn_call": {
          const targetIdx = fnIndexByName.get(e.callee);
          if (targetIdx === undefined) {
            throw new Error(`JS->WASM unknown call target '${e.callee}' in '${fn.name}'`);
          }
          const targetParamCount = extracted[targetIdx].params.length;
          for (let i = 0; i < targetParamCount; i++) {
            emitF64(e.args[i], out);
          }
          out.push(0x10, ...encodeUleb128(targetIdx));
          return;
        }
        case "iife":
          emitStmtsAsValue(e.body, out);
          return;
        default:
          throw new Error(`JS->WASM unsupported expression '${e.kind}' in '${fn.name}'`);
      }
    };

    const emitStmtsAsValue = (list, out) => {
      for (let i = 0; i < list.length; i++) {
        const st = list[i];
        const isLast = i === list.length - 1;
        if (st.kind === "let" || st.kind === "set") {
          emitF64(st.kind === "let" ? st.init : st.val, out);
          out.push(0x21, ...encodeUleb128(localIndex.get(st.name)));
          if (isLast) out.push(0x44, ...encodeF64(0));
        } else if (st.kind === "return") {
          emitF64(st.val, out);
          if (!isLast) out.push(0x0f);
        } else if (st.kind === "if") {
          emitCond(st.cond, out);
          if (isLast) {
            out.push(0x04, WASM_F64);
            emitStmtsAsValue(st.thenStmts, out);
            out.push(0x05);
            if (st.elseStmts.length > 0) emitStmtsAsValue(st.elseStmts, out);
            else out.push(0x44, ...encodeF64(0));
            out.push(0x0b);
          } else {
            out.push(0x04, 0x40);
            for (const ts of st.thenStmts) {
              if (ts.kind === "return") {
                emitF64(ts.val, out);
                out.push(0x0f);
              } else if (ts.kind === "let" || ts.kind === "set") {
                emitF64(ts.kind === "let" ? ts.init : ts.val, out);
                out.push(0x21, ...encodeUleb128(localIndex.get(ts.name)));
              }
            }
            if (st.elseStmts.length > 0) {
              out.push(0x05);
              for (const es of st.elseStmts) {
                if (es.kind === "return") {
                  emitF64(es.val, out);
                  out.push(0x0f);
                } else if (es.kind === "let" || es.kind === "set") {
                  emitF64(es.kind === "let" ? es.init : es.val, out);
                  out.push(0x21, ...encodeUleb128(localIndex.get(es.name)));
                }
              }
            }
            out.push(0x0b);
          }
        } else if (st.kind === "expr") {
          emitF64(st.e, out);
          if (!isLast) out.push(0x1a);
        }
      }
      if (list.length === 0) out.push(0x44, ...encodeF64(0));
    };

    const bodyBytes = [];
    emitStmtsAsValue(stmts, bodyBytes);
    bodyBytes.push(0x0b);

    const localDecls = extraLocals > 0 ? [[...encodeUleb128(extraLocals), WASM_F64]] : [];
    const encodedBody = [...encodeVec(localDecls), ...bodyBytes];
    codeBodies.push([...encodeUleb128(encodedBody.length), ...encodedBody]);

    typeEntries.push([
      0x60,
      ...encodeUleb128(fn.params.length),
      ...fn.params.map(() => WASM_F64),
      1,
      WASM_F64,
    ]);
    funcTypeIndices.push(encodeUleb128(fnIdx));
    exportEntries.push([...encodeStr(fn.name), 0x00, ...encodeUleb128(fnIdx)]);
  }

  // Synthesize native WASM framebuffer driver:
  //   render_frame(w: i32, h: i32, t: f64, phase: f64, eclipse: f64) -> i32
  // Loops over every pixel (x, y), calls SPL-compiled `shade_lunar_pixel`,
  // and writes RGBA directly into exported WebAssembly.Memory (zero JS/WASM per-pixel overhead).
  const shadeIdx = fnIndexByName.get("__spl_shade_lunar_pixel");
  const exportedNames = extracted.map((f) => f.name);

  if (shadeIdx !== undefined && extracted[shadeIdx].params.length === 7) {
    const renderFnIdx = extracted.length;
    const renderTypeIdx = typeEntries.length;
    // Params: 0:w(i32), 1:h(i32), 2:t(f64), 3:phase(f64), 4:eclipse(f64) -> i32 (pixel count)
    // Locals: 5:x(i32), 6:y(i32), 7:ptr(i32), 8:wf(f64), 9:hf(f64)
    typeEntries.push([
      0x60,
      5,
      WASM_I32,
      WASM_I32,
      WASM_F64,
      WASM_F64,
      WASM_F64,
      1,
      WASM_I32,
    ]);
    funcTypeIndices.push(encodeUleb128(renderTypeIdx));
    exportEntries.push([...encodeStr("render_frame"), 0x00, ...encodeUleb128(renderFnIdx)]);
    exportedNames.push("render_frame");

    const rb = [
      // wf = f64.convert_i32_u(w)
      0x20, 0x00, 0xb8, 0x21, 0x08,
      // hf = f64.convert_i32_u(h)
      0x20, 0x01, 0xb8, 0x21, 0x09,
      // y = 0; ptr = 0
      0x41, 0x00, 0x21, 0x06,
      0x41, 0x00, 0x21, 0x07,
      // block $exit_y
      0x02, 0x40,
      //   loop $loop_y
      0x03, 0x40,
      //     if (y >= h) break $exit_y
      0x20, 0x06, 0x20, 0x01, 0x4e, 0x0d, 0x01,
      //     x = 0
      0x41, 0x00, 0x21, 0x05,
      //     block $exit_x
      0x02, 0x40,
      //       loop $loop_x
      0x03, 0x40,
      //         if (x >= w) break $exit_x
      0x20, 0x05, 0x20, 0x00, 0x4e, 0x0d, 0x01,
      //         memory[ptr] = i32.trunc_f64_u(shade_lunar_pixel(x, y, wf, hf, t, phase, eclipse))
      0x20, 0x07, // ptr
      0x20, 0x05, 0xb8, // f64(x)
      0x20, 0x06, 0xb8, // f64(y)
      0x20, 0x08, // wf
      0x20, 0x09, // hf
      0x20, 0x02, // t
      0x20, 0x03, // phase
      0x20, 0x04, // eclipse
      0x10, ...encodeUleb128(shadeIdx), // call shade_lunar_pixel
      0xab, // i32.trunc_f64_u
      0x36, 0x02, 0x00, // i32.store align=4 offset=0
      //         ptr += 4
      0x20, 0x07, 0x41, 0x04, 0x6a, 0x21, 0x07,
      //         x += 1
      0x20, 0x05, 0x41, 0x01, 0x6a, 0x21, 0x05,
      //         br $loop_x
      0x0c, 0x00,
      //       end $loop_x
      0x0b,
      //     end $exit_x
      0x0b,
      //     y += 1
      0x20, 0x06, 0x41, 0x01, 0x6a, 0x21, 0x06,
      //     br $loop_y
      0x0c, 0x00,
      //   end $loop_y
      0x0b,
      // end $exit_y
      0x0b,
      // return w * h
      0x20, 0x00, 0x20, 0x01, 0x6c,
      0x0b, // end function
    ];

    const renderLocals = [
      [3, WASM_I32], // x, y, ptr
      [2, WASM_F64], // wf, hf
    ];
    const encodedRender = [...encodeVec(renderLocals), ...rb];
    codeBodies.push([...encodeUleb128(encodedRender.length), ...encodedRender]);
  }

  // Exported linear memory: 32 pages (2 MiB) — supports up to 724x724 RGBA framebuffers
  const memorySection = encodeSection(5, encodeVec([[0x00, ...encodeUleb128(32)]]));
  exportEntries.push([...encodeStr("memory"), 0x02, 0x00]);
  exportedNames.push("memory");

  const wasmBytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, // \0asm
    0x01, 0x00, 0x00, 0x00, // version 1
    ...encodeSection(1, encodeVec(typeEntries)),
    ...encodeSection(3, encodeVec(funcTypeIndices)),
    ...memorySection,
    ...encodeSection(7, encodeVec(exportEntries)),
    ...encodeSection(10, encodeVec(codeBodies)),
  ]);

  return { wasmBytes, exports: exportedNames };
}
