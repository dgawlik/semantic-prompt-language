import { callBuiltin } from "./builtins.js";
import { SignatureCatalog, computeCatalogSha256, createEmptyCatalog } from "./catalog.js";
import {
  INT64_MIN,
  SplErrorValue,
  SplObject,
  SplRecoverableError,
  SplTrapCode,
  SplTrapError,
  SplValue,
  canonicalJsonStringify,
  checkInt64,
  codePointAtIndex,
  codePointLength,
  codePointSlice,
  compareCodePoints,
  deepCloneSpl,
  deepEqualSpl,
  formatValueForTemplate,
  logicalSizeBytes,
  makeSplObject,
  normalizeFloat,
  sha256Hex,
  structuralWorkUnits,
} from "./canonical.js";
import { CheckedFunction, CheckedProgram, checkProgram } from "./checker.js";
import { parse } from "./parser.js";
import {
  BlockStmt,
  CaseLiteral,
  Expr,
  JsonSchema,
  ProgramAst,
  Stmt,
  T_BOOL,
  T_ERROR,
  T_FS_STAT,
  T_NULL,
  T_SHELL_RESULT,
  T_STRING,
  T_WEB_FETCH_RESPONSE,
  T_WEB_SEARCH_RESULT,
  makeList,
  matchesSplType,
  validateRuntimeValue,
  validateValueAgainstJsonSchema,
} from "./types.js";

export type EffectKind =
  | "model.ask"
  | "model.decide"
  | "web.search"
  | "web.fetch"
  | "fs"
  | "shell"
  | "js_tool"
  | "mcp_tool";

export interface RuntimeLimits {
  max_steps: number;
  max_call_depth: number;
  max_memory_bytes: number;
  max_state_bytes: number;
  max_effects_total: number;
  max_effects_by_kind: Record<EffectKind, number>;
}

export const DEFAULT_RUNTIME_LIMITS: RuntimeLimits = {
  max_steps: 100_000,
  max_call_depth: 64,
  max_memory_bytes: 16_777_216,
  max_state_bytes: 1_048_576,
  max_effects_total: 64,
  max_effects_by_kind: {
    "model.ask": 16,
    "model.decide": 32,
    "web.search": 8,
    "web.fetch": 16,
    fs: 32,
    shell: 8,
    js_tool: 32,
    mcp_tool: 32,
  },
};

export type EffectOutcome =
  | {
      status: "ok";
      value: SplValue;
      decision_scores?: Record<string, number>;
      confidence?: number;
    }
  | {
      status: "error";
      error: SplErrorValue;
    };

export interface EffectRecord {
  seq: number;
  kind: EffectKind;
  target: string;
  args: SplObject;
  outcome: EffectOutcome;
  non_normative_meta?: Record<string, unknown>;
}

export interface RuntimeMetrics {
  steps: number;
  peak_call_depth: number;
  peak_memory_bytes: number;
  effects_count: number;
}

export type RuntimeResult =
  | {
      status: "ok";
      value: SplValue;
      final_state: SplObject;
      metrics: RuntimeMetrics;
    }
  | {
      status: "trap";
      trap_code: SplTrapCode;
      trap_message: string;
      trap_line: number;
      trap_fn: string;
      final_state: null;
      metrics: RuntimeMetrics;
    };

export interface NormativeTrace {
  spec_version: "5";
  module?: string;
  entry_fn?: string;
  entry_args?: SplObject;
  source_sha256: string;
  catalog_sha256: string;
  lock_sha256?: string;
  inputs: SplObject;
  initial_state: SplObject;
  limits: RuntimeLimits;
  effects: EffectRecord[];
  result: RuntimeResult;
}

export interface EffectRequest {
  seq: number;
  kind: EffectKind;
  target: string;
  args: SplObject;
  schema?: JsonSchema;
  decideOptions?: string[];
}

export interface EffectStartEvent {
  seq: number;
  kind: EffectKind;
  target: string;
  args: SplObject;
  replayed: boolean;
}

export interface EffectDispatchResult {
  outcome: EffectOutcome;
  non_normative_meta?: Record<string, unknown>;
}

export interface EffectDispatcher {
  dispatch(req: EffectRequest): Promise<EffectDispatchResult>;
}

export interface CheckResult {
  source: string;
  sha256: string;
  catalogSha256: string;
  capabilities: string[];
  ast: ProgramAst;
  checked: CheckedProgram;
}

export interface RunProgramOptions {
  source?: string;
  checked?: CheckedProgram;
  sourceSha256?: string;
  lockSha256?: string;
  catalog?: SignatureCatalog;
  authorizedCapabilities?: string[];
  entryFn?: string;
  entryArgs?: unknown[] | Record<string, unknown>;
  inputs?: Record<string, unknown>;
  initialState?: Record<string, unknown>;
  limits?: Partial<RuntimeLimits>;
  dispatcher?: EffectDispatcher;
  replayLog?: EffectRecord[];
  replayMode?: "live" | "recovery" | "strict_replay";
  onLog?: (message: string, args: SplValue[]) => void;
  onEffectStart?: (event: EffectStartEvent) => void | Promise<void>;
  onEffectRecorded?: (record: EffectRecord) => void | Promise<void>;
  onCommitState?: (finalState: SplObject) => void | Promise<void>;
}

interface CallFrame {
  fn: CheckedFunction;
  locals: SplValue[];
  line: number;
}

type StmtSignal = null | { kind: "return"; value: SplValue } | { kind: "break" } | { kind: "continue" };

function truncateDisplayValue(v: SplValue, maxStringChars: number): SplValue {
  if (typeof v === "string") {
    const len = codePointLength(v);
    if (len > maxStringChars) {
      return `${codePointSlice(v, 0, maxStringChars)}... (+${len - maxStringChars} chars)`;
    }
    return v;
  }
  if (Array.isArray(v)) {
    return v.map((item) => truncateDisplayValue(item, maxStringChars));
  }
  if (v !== null && typeof v === "object") {
    return makeSplObject(
      Object.entries(v).map(([k, val]) => [k, truncateDisplayValue(val, maxStringChars)])
    );
  }
  return v;
}

export function formatEffectArgsForDisplay(
  args: SplObject,
  maxStringChars = 200,
  maxTotalChars = 1024
): string {
  const truncated = truncateDisplayValue(args, maxStringChars);
  const json = canonicalJsonStringify(truncated);
  const totalLen = codePointLength(json);
  if (totalLen > maxTotalChars) {
    return `${codePointSlice(json, 0, maxTotalChars)}... (+${totalLen - maxTotalChars} chars)`;
  }
  return json;
}

export function stripNonNormativeMeta(trace: NormativeTrace): NormativeTrace {
  return {
    ...trace,
    effects: trace.effects.map((e) => {
      const copy: EffectRecord = {
        seq: e.seq,
        kind: e.kind,
        target: e.target,
        args: deepCloneSpl(e.args) as SplObject,
        outcome:
          e.outcome.status === "ok"
            ? {
                status: "ok",
                value: deepCloneSpl(e.outcome.value),
                ...(e.outcome.decision_scores ? { decision_scores: { ...e.outcome.decision_scores } } : {}),
                ...(e.outcome.confidence !== undefined ? { confidence: e.outcome.confidence } : {}),
              }
            : {
                status: "error",
                error: deepCloneSpl(e.outcome.error as unknown as SplValue) as unknown as SplErrorValue,
              },
      };
      return copy;
    }),
  };
}

export function canonicalTraceJson(trace: NormativeTrace): string {
  return canonicalJsonStringify(stripNonNormativeMeta(trace));
}

export function normalizeSplSource(source: string): string {
  return source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Parses and statically type- and capability-checks an SPL source string
 * against a Signature Catalog.
 */
export function checkSource(source: string, catalog: SignatureCatalog = createEmptyCatalog()): CheckResult {
  const ast = parse(source);
  const checked = checkProgram(ast, catalog);
  const normalized = normalizeSplSource(source);
  return {
    source: normalized,
    sha256: sha256Hex(normalized),
    catalogSha256: computeCatalogSha256(catalog),
    capabilities: checked.capabilities,
    ast,
    checked,
  };
}

/**
 * Directly interprets a parsed and statically checked SPL AST in Node.js.
 */
export async function runProgram(options: RunProgramOptions): Promise<NormativeTrace> {
  const catalog = options.catalog ?? createEmptyCatalog();
  const catalogSha256 = computeCatalogSha256(catalog);

  let checked: CheckedProgram;
  let sourceSha256: string;

  if (options.checked) {
    checked = options.checked;
    sourceSha256 =
      options.sourceSha256 ??
      (options.source !== undefined ? sha256Hex(normalizeSplSource(options.source)) : sha256Hex("checked-ast"));
  } else if (typeof options.source === "string") {
    const res = checkSource(options.source, catalog);
    checked = res.checked;
    sourceSha256 = options.sourceSha256 ?? res.sha256;
  } else {
    throw new Error("runProgram requires either `source` or `checked`");
  }

  if (options.authorizedCapabilities) {
    const auth = new Set(options.authorizedCapabilities);
    for (const cap of checked.capabilities) {
      if (!auth.has(cap)) {
        throw new Error(`Capability '${cap}' required by program is not authorized by host`);
      }
    }
  }

  const limits: RuntimeLimits = {
    max_steps: options.limits?.max_steps ?? DEFAULT_RUNTIME_LIMITS.max_steps,
    max_call_depth: options.limits?.max_call_depth ?? DEFAULT_RUNTIME_LIMITS.max_call_depth,
    max_memory_bytes: options.limits?.max_memory_bytes ?? DEFAULT_RUNTIME_LIMITS.max_memory_bytes,
    max_state_bytes: options.limits?.max_state_bytes ?? DEFAULT_RUNTIME_LIMITS.max_state_bytes,
    max_effects_total: options.limits?.max_effects_total ?? DEFAULT_RUNTIME_LIMITS.max_effects_total,
    max_effects_by_kind: {
      ...DEFAULT_RUNTIME_LIMITS.max_effects_by_kind,
      ...(options.limits?.max_effects_by_kind ?? {}),
    },
  };

  const interp = new AstInterpreter(checked, sourceSha256, catalogSha256, limits, options);
  return interp.execute();
}

class AstInterpreter {
  private fnMap = new Map<string, CheckedFunction>();
  private frames: CallFrame[] = [];

  private inputVals: SplValue[] = [];
  private stagedState: SplValue[] = [];
  private effects: EffectRecord[] = [];
  private effectsByKind: Record<EffectKind, number> = {
    "model.ask": 0,
    "model.decide": 0,
    "web.search": 0,
    "web.fetch": 0,
    fs: 0,
    shell: 0,
    js_tool: 0,
    mcp_tool: 0,
  };

  private steps = 0;
  private peakCallDepth = 0;
  private peakMemoryBytes = 0;
  private activeLine = 1;

  private replayMode: "live" | "recovery" | "strict_replay";
  private replayLog: EffectRecord[];

  constructor(
    private readonly checked: CheckedProgram,
    private readonly sourceSha256: string,
    private readonly catalogSha256: string,
    private readonly limits: RuntimeLimits,
    private readonly options: RunProgramOptions
  ) {
    for (const fn of checked.functions) {
      this.fnMap.set(fn.name, fn);
    }
    this.replayLog = options.replayLog ?? [];
    this.replayMode = options.replayMode ?? (options.replayLog ? "recovery" : "live");
  }

  private currentFrame(): CallFrame | undefined {
    return this.frames[this.frames.length - 1];
  }

  private setLine(line: number): void {
    this.activeLine = line;
    const f = this.currentFrame();
    if (f) f.line = line;
  }

  private chargeSteps(amount: number): void {
    this.steps += amount;
    if (this.steps > this.limits.max_steps) {
      throw new SplTrapError("LIMIT_EXCEEDED", `Step budget exceeded (${this.steps} > ${this.limits.max_steps})`);
    }
  }

  private checkMemory(extraTempBytes = 0): void {
    let total = extraTempBytes;
    for (const f of this.frames) {
      for (const l of f.locals) total += logicalSizeBytes(l);
    }
    for (const inp of this.inputVals) total += logicalSizeBytes(inp);
    let stateBytes = 0;
    for (const st of this.stagedState) stateBytes += logicalSizeBytes(st);
    total += stateBytes;

    if (total > this.peakMemoryBytes) this.peakMemoryBytes = total;
    if (stateBytes > this.limits.max_state_bytes) {
      throw new SplTrapError(
        "LIMIT_EXCEEDED",
        `Durable state size exceeded (${stateBytes} > ${this.limits.max_state_bytes})`
      );
    }
    if (total > this.limits.max_memory_bytes) {
      throw new SplTrapError(
        "LIMIT_EXCEEDED",
        `Memory budget exceeded (${total} > ${this.limits.max_memory_bytes})`
      );
    }
  }

  private snapshotInputsObj(): SplObject {
    const entries: Array<[string, SplValue]> = [];
    for (let i = 0; i < this.checked.inputs.length; i++) {
      entries.push([this.checked.inputs[i].name, deepCloneSpl(this.inputVals[i])]);
    }
    return makeSplObject(entries);
  }

  private snapshotStateObj(): SplObject {
    const entries: Array<[string, SplValue]> = [];
    for (let i = 0; i < this.checked.states.length; i++) {
      entries.push([this.checked.states[i].name, deepCloneSpl(this.stagedState[i])]);
    }
    return makeSplObject(entries);
  }

  private getMetrics(): RuntimeMetrics {
    return {
      steps: this.steps,
      peak_call_depth: this.peakCallDepth,
      peak_memory_bytes: this.peakMemoryBytes,
      effects_count: this.effects.length,
    };
  }

  async execute(): Promise<NormativeTrace> {
    // 1. Validate & populate inputs
    const providedInputs = this.options.inputs ?? {};
    for (const decl of this.checked.inputs) {
      if (Object.prototype.hasOwnProperty.call(providedInputs, decl.name)) {
        const res = validateRuntimeValue(providedInputs[decl.name], decl.type, `input.${decl.name}`);
        if (!res.ok) throw new Error(`Invalid input '${decl.name}': ${res.message}`);
        this.inputVals.push(res.value);
      } else if (decl.defaultExpr) {
        const defVal = await this.evalExpr(decl.defaultExpr);
        const res = validateRuntimeValue(defVal, decl.type, `input.${decl.name}`);
        if (!res.ok) throw new Error(`Invalid default for input '${decl.name}': ${res.message}`);
        this.inputVals.push(res.value);
      } else {
        throw new Error(`Missing required input '${decl.name}'`);
      }
    }

    // 2. Load & validate initial durable state snapshot
    const providedState = this.options.initialState ?? {};
    for (const decl of this.checked.states) {
      if (Object.prototype.hasOwnProperty.call(providedState, decl.name)) {
        const res = validateRuntimeValue(providedState[decl.name], decl.type, `state.${decl.name}`);
        if (!res.ok) throw new Error(`Invalid initial state '${decl.name}': ${res.message}`);
        this.stagedState.push(res.value);
      } else {
        const initVal = await this.evalExpr(decl.initExpr);
        const res = validateRuntimeValue(initVal, decl.type, `state.${decl.name}`);
        if (!res.ok) throw new Error(`Invalid init expression for state '${decl.name}': ${res.message}`);
        this.stagedState.push(res.value);
      }
    }

    const inputsSnapshot = this.snapshotInputsObj();
    const initialStateSnapshot = this.snapshotStateObj();

    // 3. Resolve & validate target entry function and arguments
    const targetFnName =
      this.options.entryFn ??
      (this.fnMap.has("main")
        ? "main"
        : this.checked.functions.length === 1
          ? this.checked.functions[0].name
          : "");
    const targetFn = targetFnName ? this.fnMap.get(targetFnName) : undefined;
    if (!targetFn) {
      const avail = this.checked.functions.map((f) => f.name).join(", ");
      throw new Error(
        targetFnName
          ? `Entry function '${targetFnName}' not found (available: ${avail || "none"})`
          : `Module '${this.checked.moduleName ?? "anonymous"}' has multiple functions (${avail}); specify entryFn`
      );
    }

    const validatedEntryArgs: SplValue[] = [];
    const rawEntryArgs = this.options.entryArgs;
    if (Array.isArray(rawEntryArgs)) {
      if (rawEntryArgs.length !== targetFn.params.length) {
        throw new Error(
          `Function '${targetFn.name}' expects ${targetFn.params.length} argument(s), got ${rawEntryArgs.length}`
        );
      }
      for (let i = 0; i < targetFn.params.length; i++) {
        const param = targetFn.params[i];
        const res = validateRuntimeValue(rawEntryArgs[i], param.type, `arg.${param.name}`);
        if (!res.ok) throw new Error(`Invalid argument '${param.name}': ${res.message}`);
        validatedEntryArgs.push(res.value);
      }
    } else if (rawEntryArgs !== undefined) {
      for (const param of targetFn.params) {
        if (!Object.prototype.hasOwnProperty.call(rawEntryArgs, param.name)) {
          throw new Error(`Missing required argument '${param.name}' for function '${targetFn.name}'`);
        }
        const res = validateRuntimeValue(rawEntryArgs[param.name], param.type, `arg.${param.name}`);
        if (!res.ok) throw new Error(`Invalid argument '${param.name}': ${res.message}`);
        validatedEntryArgs.push(res.value);
      }
    } else if (targetFn.params.length > 0) {
      const missingNames = targetFn.params.map((p) => p.name).join(", ");
      throw new Error(`Missing required argument(s) (${missingNames}) for function '${targetFn.name}'`);
    }

    const includeEntryMeta =
      this.checked.moduleName !== undefined || targetFn.name !== "main" || validatedEntryArgs.length > 0;
    const entryMeta = includeEntryMeta
      ? {
          ...(this.checked.moduleName !== undefined ? { module: this.checked.moduleName } : {}),
          entry_fn: targetFn.name,
          entry_args: makeSplObject(
            targetFn.params.map((p, i) => [p.name, deepCloneSpl(validatedEntryArgs[i])] as [string, SplValue])
          ),
        }
      : {};

    // Reset runtime metrics before executing entry function
    this.steps = 0;
    this.peakCallDepth = 0;
    this.peakMemoryBytes = 0;

    try {
      this.checkMemory();
      const retVal = await this.execFunction(targetFn.name, validatedEntryArgs);
      const finalState = this.snapshotStateObj();

      // Transactional commit ONLY on normal completion
      if (this.options.onCommitState) {
        await this.options.onCommitState(deepCloneSpl(finalState) as SplObject);
      }

      return {
        spec_version: "5",
        ...entryMeta,
        source_sha256: this.sourceSha256,
        catalog_sha256: this.catalogSha256,
        ...(this.options.lockSha256 ? { lock_sha256: this.options.lockSha256 } : {}),
        inputs: inputsSnapshot,
        initial_state: initialStateSnapshot,
        limits: this.limits,
        effects: this.effects,
        result: {
          status: "ok",
          value: retVal,
          final_state: finalState,
          metrics: this.getMetrics(),
        },
      };
    } catch (err) {
      const curFrame = this.currentFrame();
      const trapFn = curFrame ? curFrame.fn.name : targetFn.name;
      const trapLine = curFrame ? curFrame.line : this.activeLine;

      let trapCode: SplTrapCode = "VM_INVARIANT_VIOLATION";
      let trapMessage = err instanceof Error ? err.message : String(err);

      if (err instanceof SplTrapError) {
        trapCode = err.trapCode;
        trapMessage = err.message;
      } else if (err instanceof SplRecoverableError) {
        trapCode = "UNHANDLED_ERROR";
        trapMessage = `${err.errObj.code}: ${err.errObj.message}`;
      }

      return {
        spec_version: "5",
        ...entryMeta,
        source_sha256: this.sourceSha256,
        catalog_sha256: this.catalogSha256,
        ...(this.options.lockSha256 ? { lock_sha256: this.options.lockSha256 } : {}),
        inputs: inputsSnapshot,
        initial_state: initialStateSnapshot,
        limits: this.limits,
        effects: this.effects,
        result: {
          status: "trap",
          trap_code: trapCode,
          trap_message: trapMessage,
          trap_line: trapLine,
          trap_fn: trapFn,
          final_state: null, // rolled back
          metrics: this.getMetrics(),
        },
      };
    }
  }

  private async execFunction(fnName: string, args: SplValue[]): Promise<SplValue> {
    const fn = this.fnMap.get(fnName);
    if (!fn) {
      throw new SplTrapError("VM_INVARIANT_VIOLATION", `Function '${fnName}' not found`);
    }
    const locals: SplValue[] = new Array(fn.localsCount).fill(null);
    for (let i = 0; i < fn.params.length; i++) {
      locals[fn.params[i].slot] = deepCloneSpl(args[i]);
    }
    const frame: CallFrame = { fn, locals, line: fn.body.span.line };
    this.frames.push(frame);
    if (this.frames.length > this.peakCallDepth) {
      this.peakCallDepth = this.frames.length;
    }
    if (this.frames.length > this.limits.max_call_depth) {
      throw new SplTrapError(
        "LIMIT_EXCEEDED",
        `Call depth exceeded (${this.frames.length} > ${this.limits.max_call_depth})`
      );
    }
    this.checkMemory();

    try {
      const sig = await this.execBlock(fn.body);
      const retVal = sig && sig.kind === "return" ? sig.value : null;
      this.frames.pop();
      return retVal;
    } catch (err) {
      // Unwind on recoverable error (leave frames intact on trap for diagnostics)
      if (err instanceof SplRecoverableError) {
        this.frames.pop();
      }
      throw err;
    }
  }

  private async execBlock(block: BlockStmt): Promise<StmtSignal> {
    for (const stmt of block.stmts) {
      const sig = await this.execStmt(stmt);
      if (sig !== null) return sig;
    }
    return null;
  }

  private async execStmt(stmt: Stmt): Promise<StmtSignal> {
    this.setLine(stmt.span.line);
    this.chargeSteps(1);
    const frame = this.currentFrame()!;
    const sm = this.checked.stmtMeta.get(stmt);

    switch (stmt.kind) {
      case "let": {
        const val = await this.evalExpr(stmt.init);
        frame.locals[sm!.localSlot!] = deepCloneSpl(val);
        this.checkMemory();
        return null;
      }

      case "assign": {
        const root = sm!.assignRoot!;
        const segs = stmt.target.segments;
        if (segs.length === 0) {
          const rhs = await this.evalExpr(stmt.value);
          const cloned = deepCloneSpl(rhs);
          if (root.kind === "local") {
            frame.locals[root.slot] = cloned;
          } else if (root.kind === "state") {
            this.stagedState[root.index] = cloned;
          } else {
            throw new SplTrapError("VM_INVARIANT_VIOLATION", "Cannot assign to immutable input");
          }
          this.checkMemory();
          return null;
        }

        // Evaluate all index expressions left-to-right, then RHS
        const keys: Array<{ kind: "field"; name: string } | { kind: "index"; key: SplValue }> = [];
        for (const seg of segs) {
          if (seg.kind === "field") {
            keys.push({ kind: "field", name: seg.name });
          } else {
            keys.push({ kind: "index", key: await this.evalExpr(seg.index) });
          }
        }
        const rhs = await this.evalExpr(stmt.value);

        const curRoot =
          root.kind === "local"
            ? frame.locals[root.slot]
            : root.kind === "state"
              ? this.stagedState[root.index]
              : (() => {
                  throw new SplTrapError("VM_INVARIANT_VIOLATION", "Cannot assign to immutable input");
                })();

        const updatedRoot = this.updateNestedValue(curRoot, keys, 0, rhs);
        if (root.kind === "local") {
          frame.locals[root.slot] = updatedRoot;
        } else {
          this.stagedState[root.index] = updatedRoot;
        }
        this.checkMemory();
        return null;
      }

      case "if": {
        const cond = (await this.evalExpr(stmt.cond)) as boolean;
        if (cond) {
          return this.execBlock(stmt.thenBlock);
        }
        if (stmt.elseBranch) {
          if (stmt.elseBranch.kind === "block") {
            return this.execBlock(stmt.elseBranch);
          }
          return this.execStmt(stmt.elseBranch);
        }
        return null;
      }

      case "switch": {
        const disc = await this.evalExpr(stmt.discriminant);
        for (const c of stmt.cases) {
          for (const lit of c.literals) {
            this.chargeSteps(1);
            if (deepEqualSpl(disc, caseLiteralValue(lit))) {
              return this.execBlock(c.body);
            }
          }
        }
        if (stmt.defaultBlock) {
          return this.execBlock(stmt.defaultBlock);
        }
        return null;
      }

      case "while": {
        while (true) {
          this.chargeSteps(1);
          const cond = (await this.evalExpr(stmt.cond)) as boolean;
          if (!cond) break;
          const sig = await this.execBlock(stmt.body);
          if (sig !== null) {
            if (sig.kind === "break") break;
            if (sig.kind === "continue") continue;
            return sig; // return
          }
        }
        return null;
      }

      case "loop": {
        while (true) {
          this.chargeSteps(1);
          const sig = await this.execBlock(stmt.body);
          if (sig !== null) {
            if (sig.kind === "break") break;
            if (sig.kind === "continue") continue;
            return sig; // return
          }
        }
        return null;
      }

      case "for": {
        const iterable = (await this.evalExpr(stmt.iterable)) as SplValue[];
        // Value-semantic snapshot so mutations to the source variable never affect iteration
        const snapshot = iterable.map(deepCloneSpl);
        const itemSlot = sm!.forItemSlot!;
        for (let i = 0; i < snapshot.length; i++) {
          this.chargeSteps(1);
          frame.locals[itemSlot] = deepCloneSpl(snapshot[i]);
          this.checkMemory();
          const sig = await this.execBlock(stmt.body);
          if (sig !== null) {
            if (sig.kind === "break") break;
            if (sig.kind === "continue") continue;
            return sig; // return
          }
        }
        return null;
      }

      case "try": {
        try {
          return await this.execBlock(stmt.tryBlock);
        } catch (err) {
          if (err instanceof SplRecoverableError) {
            frame.locals[sm!.catchSlot!] = deepCloneSpl(err.errObj as unknown as SplValue);
            this.checkMemory();
            return await this.execBlock(stmt.catchBlock);
          }
          throw err;
        }
      }

      case "return": {
        const val = stmt.value ? await this.evalExpr(stmt.value) : null;
        return { kind: "return", value: deepCloneSpl(val) };
      }

      case "break":
        return { kind: "break" };

      case "continue":
        return { kind: "continue" };

      case "expr_stmt": {
        await this.evalExpr(stmt.expr);
        return null;
      }
    }
  }

  private updateNestedValue(
    container: SplValue,
    keys: Array<{ kind: "field"; name: string } | { kind: "index"; key: SplValue }>,
    depth: number,
    newVal: SplValue
  ): SplValue {
    const seg = keys[depth];
    const isLast = depth === keys.length - 1;

    if (seg.kind === "field") {
      if (container === null || typeof container !== "object" || Array.isArray(container)) {
        throw new SplTrapError("VM_INVARIANT_VIOLATION", `Field assignment on non-record`);
      }
      const nextChild = isLast
        ? deepCloneSpl(newVal)
        : this.updateNestedValue(container[seg.name], keys, depth + 1, newVal);
      const entries: Array<[string, SplValue]> = [];
      let found = false;
      for (const k of Object.keys(container)) {
        if (k === seg.name) {
          entries.push([k, nextChild]);
          found = true;
        } else {
          entries.push([k, deepCloneSpl(container[k])]);
        }
      }
      if (!found) entries.push([seg.name, nextChild]);
      return makeSplObject(entries);
    }

    // Index segment (list or map)
    if (Array.isArray(container)) {
      const idx = Number(seg.key as bigint);
      if (idx < 0 || idx >= container.length) {
        throw new SplTrapError("INDEX_OUT_OF_BOUNDS", `List index ${idx} out of bounds (len ${container.length})`);
      }
      const nextChild = isLast
        ? deepCloneSpl(newVal)
        : this.updateNestedValue(container[idx], keys, depth + 1, newVal);
      const next = container.map(deepCloneSpl);
      next[idx] = nextChild;
      return next;
    }

    if (container !== null && typeof container === "object") {
      const key = seg.key as string;
      let nextChild: SplValue;
      if (isLast) {
        nextChild = deepCloneSpl(newVal);
      } else {
        if (!Object.prototype.hasOwnProperty.call(container, key)) {
          throw new SplRecoverableError("KEY_NOT_FOUND", `Map key '${key}' not found`, false);
        }
        nextChild = this.updateNestedValue(container[key], keys, depth + 1, newVal);
      }
      const entries: Array<[string, SplValue]> = [];
      let found = false;
      for (const k of Object.keys(container)) {
        if (k === key) {
          entries.push([k, nextChild]);
          found = true;
        } else {
          entries.push([k, deepCloneSpl(container[k])]);
        }
      }
      if (!found) entries.push([key, nextChild]);
      return makeSplObject(entries);
    }

    throw new SplTrapError("VM_INVARIANT_VIOLATION", `Index assignment on unsupported value`);
  }

  private async evalExpr(expr: Expr): Promise<SplValue> {
    this.setLine(expr.span.line);
    this.chargeSteps(1);
    const meta = this.checked.exprMeta.get(expr)!;

    switch (expr.kind) {
      case "lit_null":
        return null;
      case "lit_bool":
        return expr.value;
      case "lit_int":
        return expr.value;
      case "lit_float":
        return normalizeFloat(expr.value);
      case "lit_string":
        return expr.value;

      case "template_str": {
        const parts: string[] = [];
        for (const p of expr.parts) {
          if (p.kind === "text") {
            parts.push(p.value);
          } else {
            const v = await this.evalExpr(p.expr);
            parts.push(formatValueForTemplate(v));
          }
        }
        const joined = parts.join("");
        const work = codePointLength(joined);
        if (work >= 64) this.chargeSteps(Math.floor(work / 64));
        this.checkMemory(logicalSizeBytes(joined));
        return joined;
      }

      case "list_lit": {
        const items: SplValue[] = [];
        for (const it of expr.items) {
          items.push(deepCloneSpl(await this.evalExpr(it)));
        }
        if (items.length >= 64) this.chargeSteps(Math.floor(items.length / 64));
        this.checkMemory(logicalSizeBytes(items));
        return items;
      }

      case "typed_empty_list":
        return [];

      case "typed_empty_map":
        return makeSplObject([]);

      case "record_lit": {
        const outMap = new Map<string, SplValue>();
        for (const e of expr.entries) {
          if (e.kind === "spread") {
            const sv = await this.evalExpr(e.expr);
            if (sv === null || typeof sv !== "object" || Array.isArray(sv)) {
              throw new SplTrapError("VM_INVARIANT_VIOLATION", "Spread operand in record literal must be a record or map");
            }
            for (const [k, v] of Object.entries(sv as SplObject)) {
              outMap.set(k, deepCloneSpl(v));
            }
          } else {
            outMap.set(e.key, deepCloneSpl(await this.evalExpr(e.value)));
          }
        }
        if (outMap.size >= 64) this.chargeSteps(Math.floor(outMap.size / 64));
        const obj = makeSplObject(outMap.entries());
        this.checkMemory(logicalSizeBytes(obj));
        return obj;
      }

      case "var_ref": {
        const binding = meta.resolvedBinding!;
        if (binding.kind === "local") {
          return deepCloneSpl(this.currentFrame()!.locals[binding.slot]);
        }
        if (binding.kind === "input") {
          return deepCloneSpl(this.inputVals[binding.index]);
        }
        return deepCloneSpl(this.stagedState[binding.index]);
      }

      case "unary": {
        const v = await this.evalExpr(expr.operand);
        if (expr.op === "!") return !(v as boolean);
        if (expr.op === "~") return BigInt.asIntN(64, ~(v as bigint));
        if (typeof v === "bigint") return checkInt64(-v);
        return normalizeFloat(-(v as number));
      }

      case "binary": {
        // Short-circuiting operators
        if (expr.op === "&&") {
          const l = (await this.evalExpr(expr.left)) as boolean;
          if (!l) return false;
          return (await this.evalExpr(expr.right)) as boolean;
        }
        if (expr.op === "||") {
          const l = (await this.evalExpr(expr.left)) as boolean;
          if (l) return true;
          return (await this.evalExpr(expr.right)) as boolean;
        }
        if (expr.op === "??") {
          const l = await this.evalExpr(expr.left);
          if (l !== null) return l;
          return await this.evalExpr(expr.right);
        }

        const a = await this.evalExpr(expr.left);
        const b = await this.evalExpr(expr.right);

        switch (expr.op) {
          case "==": {
            const work = structuralWorkUnits(a) + structuralWorkUnits(b);
            if (work >= 64) this.chargeSteps(Math.floor(work / 64));
            return deepEqualSpl(a, b);
          }
          case "!=": {
            const work = structuralWorkUnits(a) + structuralWorkUnits(b);
            if (work >= 64) this.chargeSteps(Math.floor(work / 64));
            return !deepEqualSpl(a, b);
          }
          case "&":
            return BigInt.asIntN(64, (a as bigint) & (b as bigint));
          case "|":
            return BigInt.asIntN(64, (a as bigint) | (b as bigint));
          case "^":
            return BigInt.asIntN(64, (a as bigint) ^ (b as bigint));
          case "<<": {
            const n = b as bigint;
            if (n < 0n || n > 63n) throw new SplTrapError("SHIFT_OUT_OF_RANGE", `Shift count ${n} outside [0, 63]`);
            return BigInt.asIntN(64, (a as bigint) << n);
          }
          case ">>": {
            const n = b as bigint;
            if (n < 0n || n > 63n) throw new SplTrapError("SHIFT_OUT_OF_RANGE", `Shift count ${n} outside [0, 63]`);
            return BigInt.asIntN(64, (a as bigint) >> n);
          }
          case ">>>": {
            const n = b as bigint;
            if (n < 0n || n > 63n) throw new SplTrapError("SHIFT_OUT_OF_RANGE", `Shift count ${n} outside [0, 63]`);
            return BigInt.asIntN(64, BigInt.asUintN(64, a as bigint) >> n);
          }
          case "+": {
            if (typeof a === "string") {
              const joined = a + (b as string);
              const work = codePointLength(joined);
              if (work >= 64) this.chargeSteps(Math.floor(work / 64));
              this.checkMemory(logicalSizeBytes(joined));
              return joined;
            }
            if (typeof a === "number") return normalizeFloat(a + (b as number));
            return checkInt64((a as bigint) + (b as bigint));
          }
          case "-":
            if (typeof a === "number") return normalizeFloat(a - (b as number));
            return checkInt64((a as bigint) - (b as bigint));
          case "*":
            if (typeof a === "number") return normalizeFloat(a * (b as number));
            return checkInt64((a as bigint) * (b as bigint));
          case "/": {
            if (typeof a === "number") return normalizeFloat(a / (b as number));
            const bi = b as bigint;
            const ai = a as bigint;
            if (bi === 0n) throw new SplTrapError("DIV_BY_ZERO", "Integer division by zero");
            if (ai === INT64_MIN && bi === -1n) throw new SplTrapError("NUM_OVERFLOW", "INT64_MIN / -1 overflow");
            return checkInt64(ai / bi);
          }
          case "%": {
            const bi = b as bigint;
            const ai = a as bigint;
            if (bi === 0n) throw new SplTrapError("DIV_BY_ZERO", "Integer modulo by zero");
            if (ai === INT64_MIN && bi === -1n) throw new SplTrapError("NUM_OVERFLOW", "INT64_MIN % -1 overflow");
            return checkInt64(ai % bi);
          }
          case "<":
            if (typeof a === "string") return compareCodePoints(a, b as string) < 0;
            return (a as number | bigint) < (b as number | bigint);
          case "<=":
            if (typeof a === "string") return compareCodePoints(a, b as string) <= 0;
            return (a as number | bigint) <= (b as number | bigint);
          case ">":
            if (typeof a === "string") return compareCodePoints(a, b as string) > 0;
            return (a as number | bigint) > (b as number | bigint);
          case ">=":
            if (typeof a === "string") return compareCodePoints(a, b as string) >= 0;
            return (a as number | bigint) >= (b as number | bigint);
        }
      }

      case "range": {
        const start = (await this.evalExpr(expr.start)) as bigint;
        const end = (await this.evalExpr(expr.end)) as bigint;
        const countBig = expr.inclusive ? end - start + 1n : end - start;
        if (countBig <= 0n) {
          return [];
        }
        const maxRangeElems = Math.floor(this.limits.max_memory_bytes / 8) + 1;
        if (countBig > BigInt(maxRangeElems)) {
          throw new SplTrapError("LIMIT_EXCEEDED", `Range length ${countBig} exceeds memory budget`);
        }
        const count = Number(countBig);
        const items: SplValue[] = new Array(count);
        for (let i = 0; i < count; i++) {
          items[i] = checkInt64(start + BigInt(i));
        }
        if (count >= 64) this.chargeSteps(Math.floor(count / 64));
        this.checkMemory(logicalSizeBytes(items));
        return items;
      }

      case "await": {
        return await this.evalExpr(expr.expr);
      }

      case "lambda": {
        throw new SplTrapError("VM_INVARIANT_VIOLATION", "Lambda must be passed directly to a higher-order seq.* builtin");
      }

      case "cast": {
        const val = await this.evalExpr(expr.expr);
        if (meta.castKind === "i2f") {
          return normalizeFloat(Number(val as bigint));
        }
        if (meta.castKind === "f2i") {
          const a = normalizeFloat(val as number);
          const trunc = Math.trunc(a);
          if (trunc < -9223372036854775808 || trunc >= 9223372036854775808) {
            throw new SplTrapError("NUM_OVERFLOW", `Float ${a} out of signed 64-bit integer range`);
          }
          return checkInt64(BigInt(trunc));
        }
        if (meta.castKind === "json") {
          const res = validateValueAgainstJsonSchema(val, meta.schema!, "$");
          if (!res.ok) {
            throw new SplRecoverableError("CAST_ERROR", res.message, false);
          }
          return res.value;
        }
        return val;
      }

      case "type_check": {
        const val = await this.evalExpr(expr.expr);
        return matchesSplType(val, meta.isTargetType!);
      }

      case "try_opt": {
        try {
          return await this.evalExpr(expr.expr);
        } catch (err) {
          if (err instanceof SplRecoverableError) {
            return null;
          }
          throw err;
        }
      }

      case "prop_access": {
        const obj = await this.evalExpr(expr.object);
        if (expr.optional && obj === null) return null;
        if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
          throw new SplTrapError("VM_INVARIANT_VIOLATION", `Property access '.${expr.property}' on non-record`);
        }
        if (!Object.prototype.hasOwnProperty.call(obj, expr.property)) {
          return null;
        }
        return deepCloneSpl(obj[expr.property]);
      }

      case "index_access": {
        const col = await this.evalExpr(expr.object);
        if (expr.optional && col === null) return null;
        const idx = await this.evalExpr(expr.index);
        if (Array.isArray(col)) {
          const i = Number(idx as bigint);
          if (i < 0 || i >= col.length) {
            throw new SplTrapError("INDEX_OUT_OF_BOUNDS", `List index ${i} out of bounds (len ${col.length})`);
          }
          return deepCloneSpl(col[i]);
        }
        if (typeof col === "string") {
          return codePointAtIndex(col, Number(idx as bigint));
        }
        if (col !== null && typeof col === "object") {
          const key = idx as string;
          if (!Object.prototype.hasOwnProperty.call(col, key)) {
            if (expr.optional) return null;
            throw new SplRecoverableError("KEY_NOT_FOUND", `Map key '${key}' not found`, false);
          }
          return deepCloneSpl(col[key]);
        }
        throw new SplTrapError("VM_INVARIANT_VIOLATION", `Index on unsupported value`);
      }

      case "call": {
        if (
          meta.builtinId === "seq.map" ||
          meta.builtinId === "seq.filter" ||
          meta.builtinId === "seq.reduce" ||
          meta.builtinId === "seq.flat_map" ||
          meta.builtinId === "seq.sort_by" ||
          meta.builtinId === "seq.group_by" ||
          meta.builtinId === "seq.find"
        ) {
          return await this.evalHigherOrderSeqBuiltin(meta.builtinId, expr.args);
        }

        const callArgs: SplValue[] = [];
        for (const a of expr.args) {
          callArgs.push(await this.evalExpr(a));
        }

        if (meta.builtinId === "sys.sleep_ms") {
          const msBig = callArgs[0] as bigint;
          if (msBig < 0n) {
            throw new SplRecoverableError("INVALID_ARGUMENT", `sys.sleep_ms requires non-negative duration, got ${msBig}`, false);
          }
          if (this.replayMode !== "strict_replay" && msBig > 0n) {
            const ms = Number(msBig > 60_000n ? 60_000n : msBig);
            await new Promise<void>((resolve) => setTimeout(resolve, ms));
          }
          return null;
        }

        if (meta.builtinId === "sys.env") {
          const envKey = callArgs[0] as string;
          if (this.options.catalog?.env && !this.options.catalog.env.allow.includes(envKey)) {
            throw new SplRecoverableError(
              "POLICY_DENIED",
              `Environment variable '${envKey}' is not allowed by catalog [env].allow`,
              false
            );
          }
          const res = callBuiltin(meta.builtinId, callArgs, { onLog: this.options.onLog });
          this.checkMemory(logicalSizeBytes(res.value));
          return res.value;
        }

        if (meta.builtinId === "sys.http_req") {
          const method = callArgs[0] as string;
          const url = callArgs[1] as string;
          const headers = callArgs[2] as SplObject | null;
          const body = callArgs[3] as string | null;
          const entries: Array<[string, SplValue]> = [
            ["method", method],
            ["url", url],
          ];
          if (headers !== null) entries.push(["headers", headers]);
          if (body !== null) entries.push(["body", body]);
          const effArgs = makeSplObject(entries);
          const res = await this.invokeEffect(
            "web.fetch",
            "fetch",
            effArgs,
            (v) => validateRuntimeValue(v, T_WEB_FETCH_RESPONSE, "$"),
            "TOOL_SCHEMA_ERROR"
          );
          this.checkMemory(logicalSizeBytes(res));
          return res;
        }

        if (meta.builtinId) {
          const res = callBuiltin(meta.builtinId, callArgs, { onLog: this.options.onLog });
          if (res.workUnits >= 64) this.chargeSteps(Math.floor(res.workUnits / 64));
          this.checkMemory(logicalSizeBytes(res.value));
          return res.value;
        }
        return await this.execFunction(meta.fnName!, callArgs);
      }

      case "eff_ask": {
        const profile = (expr.args[0] as Extract<Expr, { kind: "lit_string" }>).value;
        const prompt = (await this.evalExpr(expr.args[1])) as string;
        const opts = expr.args[2] ? ((await this.evalExpr(expr.args[2])) as SplObject) : {};
        const schema = meta.schema!;
        const effArgs = makeSplObject([["prompt", prompt], ...Object.entries(opts)]);
        const res = await this.invokeEffect(
          "model.ask",
          profile,
          effArgs,
          (v) => validateValueAgainstJsonSchema(v as SplValue, schema, "$"),
          "MODEL_SCHEMA_ERROR",
          { schema }
        );
        this.checkMemory(logicalSizeBytes(res));
        return res;
      }

      case "eff_decide": {
        const profile = (expr.args[0] as Extract<Expr, { kind: "lit_string" }>).value;
        const prompt = (await this.evalExpr(expr.args[1])) as string;
        const optionsList = meta.decideOptions!;
        const cfg = expr.args[3] ? ((await this.evalExpr(expr.args[3])) as SplObject) : {};

        const hasMinConf = Object.prototype.hasOwnProperty.call(cfg, "min_confidence");
        if (hasMinConf) {
          const mc = cfg.min_confidence as number;
          if (typeof mc !== "number" || !Number.isFinite(mc) || mc < 0 || mc > 1) {
            throw new SplRecoverableError(
              "INVALID_ARGUMENT",
              `min_confidence must be in [0.0, 1.0], got ${String(mc)}`,
              false
            );
          }
        }

        const effArgs = makeSplObject([
          ["options", optionsList],
          ["prompt", prompt],
          ...Object.entries(cfg),
        ]);
        const res = await this.invokeEffect(
          "model.decide",
          profile,
          effArgs,
          (v) => {
            if (v === null) {
              if (hasMinConf) return { ok: true, value: null };
              return { ok: false, message: "Decision API returned null without min_confidence" };
            }
            if (typeof v !== "string" || !optionsList.includes(v)) {
              return { ok: false, message: `Decision choice '${String(v)}' not in allowed options` };
            }
            return { ok: true, value: v };
          },
          "MODEL_SCHEMA_ERROR",
          { decideOptions: optionsList }
        );
        this.checkMemory(logicalSizeBytes(res));
        return res;
      }

      case "eff_web_search": {
        const query = (await this.evalExpr(expr.args[0])) as string;
        const opts = expr.args[1] ? ((await this.evalExpr(expr.args[1])) as SplObject) : {};
        const effArgs = makeSplObject([["query", query], ...Object.entries(opts)]);
        const res = await this.invokeEffect(
          "web.search",
          "search",
          effArgs,
          (v) => validateRuntimeValue(v, makeList(T_WEB_SEARCH_RESULT), "$"),
          "TOOL_SCHEMA_ERROR"
        );
        this.checkMemory(logicalSizeBytes(res));
        return res;
      }

      case "eff_web_fetch": {
        const url = (await this.evalExpr(expr.args[0])) as string;
        const opts = expr.args[1] ? ((await this.evalExpr(expr.args[1])) as SplObject) : {};
        const optEntries: Array<[string, SplValue]> = [["url", url]];
        for (const [k, v] of Object.entries(opts)) {
          if (v !== null) optEntries.push([k, v]);
        }
        const effArgs = makeSplObject(optEntries);
        const res = await this.invokeEffect(
          "web.fetch",
          "fetch",
          effArgs,
          (v) => validateRuntimeValue(v, T_WEB_FETCH_RESPONSE, "$"),
          "TOOL_SCHEMA_ERROR"
        );
        this.checkMemory(logicalSizeBytes(res));
        return res;
      }

      case "eff_fs": {
        const fsOp = expr.op;
        const root = (expr.args[0] as Extract<Expr, { kind: "lit_string" }>).value;
        const pathStr = (await this.evalExpr(expr.args[1])) as string;
        const content = expr.args[2] ? ((await this.evalExpr(expr.args[2])) as string) : undefined;
        const entries: Array<[string, SplValue]> = [
          ["op", fsOp],
          ["path", pathStr],
          ["root", root],
        ];
        if (content !== undefined) entries.push(["content", content]);
        const effArgs = makeSplObject(entries);

        const validator = (v: unknown) => {
          if (fsOp === "read") return validateRuntimeValue(v, T_STRING, "$");
          if (fsOp === "write" || fsOp === "append") return validateRuntimeValue(v, T_NULL, "$");
          if (fsOp === "exists") return validateRuntimeValue(v, T_BOOL, "$");
          if (fsOp === "list" || fsOp === "walk") return validateRuntimeValue(v, makeList(T_STRING), "$");
          return validateRuntimeValue(v, T_FS_STAT, "$");
        };

        const res = await this.invokeEffect("fs", `${root}:${fsOp}`, effArgs, validator, "FS_ERROR");
        this.checkMemory(logicalSizeBytes(res));
        return res;
      }

      case "eff_shell": {
        const profile = (expr.args[0] as Extract<Expr, { kind: "lit_string" }>).value;
        const argRec = (await this.evalExpr(expr.args[1])) as SplObject;
        const res = await this.invokeEffect(
          "shell",
          profile,
          argRec,
          (v) => validateRuntimeValue(v, T_SHELL_RESULT, "$"),
          "SHELL_ERROR"
        );
        this.checkMemory(logicalSizeBytes(res));
        return res;
      }

      case "eff_js_tool": {
        const schema = meta.schema!;
        const argRec = (await this.evalExpr(expr.arg)) as SplObject;
        const res = await this.invokeEffect(
          "js_tool",
          expr.name,
          argRec,
          (v) => validateValueAgainstJsonSchema(v as SplValue, schema, "$"),
          "TOOL_SCHEMA_ERROR",
          { schema }
        );
        this.checkMemory(logicalSizeBytes(res));
        return res;
      }

      case "eff_mcp_tool": {
        const schema = meta.schema!;
        const argRec = (await this.evalExpr(expr.arg)) as SplObject;
        const res = await this.invokeEffect(
          "mcp_tool",
          `${expr.server}.${expr.tool}`,
          argRec,
          (v) => validateValueAgainstJsonSchema(v as SplValue, schema, "$"),
          "TOOL_SCHEMA_ERROR",
          { schema }
        );
        this.checkMemory(logicalSizeBytes(res));
        return res;
      }
    }
  }

  private async evalLambdaExpr(lamExpr: Expr, argVals: SplValue[]): Promise<SplValue> {
    if (lamExpr.kind !== "lambda") {
      throw new SplTrapError("VM_INVARIANT_VIOLATION", "Expected lambda expression");
    }
    const meta = this.checked.exprMeta.get(lamExpr);
    const slots = meta?.lambdaParamSlots ?? [];
    const frame = this.currentFrame()!;
    const saved: SplValue[] = slots.map((s) => frame.locals[s]);
    try {
      for (let i = 0; i < slots.length; i++) {
        frame.locals[slots[i]] = deepCloneSpl(argVals[i]);
      }
      return await this.evalExpr(lamExpr.body);
    } finally {
      for (let i = 0; i < slots.length; i++) {
        frame.locals[slots[i]] = saved[i];
      }
    }
  }

  private async evalHigherOrderSeqBuiltin(id: string, args: Expr[]): Promise<SplValue> {
    const xs = ((await this.evalExpr(args[0])) as SplValue[]).map(deepCloneSpl);
    switch (id) {
      case "seq.map": {
        const out: SplValue[] = [];
        for (const item of xs) {
          this.chargeSteps(1);
          out.push(deepCloneSpl(await this.evalLambdaExpr(args[1], [item])));
        }
        this.checkMemory(logicalSizeBytes(out));
        return out;
      }
      case "seq.flat_map": {
        const out: SplValue[] = [];
        for (const item of xs) {
          this.chargeSteps(1);
          const sub = (await this.evalLambdaExpr(args[1], [item])) as SplValue[];
          for (const s of sub) out.push(deepCloneSpl(s));
        }
        this.checkMemory(logicalSizeBytes(out));
        return out;
      }
      case "seq.filter": {
        const out: SplValue[] = [];
        for (const item of xs) {
          this.chargeSteps(1);
          const keep = (await this.evalLambdaExpr(args[1], [item])) as boolean;
          if (keep) out.push(deepCloneSpl(item));
        }
        this.checkMemory(logicalSizeBytes(out));
        return out;
      }
      case "seq.find": {
        for (const item of xs) {
          this.chargeSteps(1);
          const hit = (await this.evalLambdaExpr(args[1], [item])) as boolean;
          if (hit) return deepCloneSpl(item);
        }
        return null;
      }
      case "seq.reduce": {
        let acc = deepCloneSpl(await this.evalExpr(args[1]));
        for (const item of xs) {
          this.chargeSteps(1);
          acc = deepCloneSpl(await this.evalLambdaExpr(args[2], [acc, item]));
          this.checkMemory(logicalSizeBytes(acc));
        }
        return acc;
      }
      case "seq.sort_by": {
        const keyed: Array<{ val: SplValue; key: SplValue; idx: number }> = [];
        for (let i = 0; i < xs.length; i++) {
          this.chargeSteps(1);
          const key = await this.evalLambdaExpr(args[1], [xs[i]]);
          keyed.push({ val: xs[i], key, idx: i });
        }
        keyed.sort((a, b) => {
          let cmp = 0;
          if (typeof a.key === "bigint" && typeof b.key === "bigint") {
            cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
          } else if (typeof a.key === "number" && typeof b.key === "number") {
            cmp = a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
          } else if (typeof a.key === "string" && typeof b.key === "string") {
            cmp = compareCodePoints(a.key, b.key);
          } else if (typeof a.key === "boolean" && typeof b.key === "boolean") {
            cmp = a.key === b.key ? 0 : a.key ? 1 : -1;
          }
          return cmp !== 0 ? cmp : a.idx - b.idx;
        });
        const out = keyed.map((k) => k.val);
        const n = xs.length;
        if (n > 1) this.chargeSteps(Math.floor((n * Math.ceil(Math.log2(n))) / 64));
        this.checkMemory(logicalSizeBytes(out));
        return out;
      }
      case "seq.group_by": {
        const groups = new Map<string, SplValue[]>();
        for (const item of xs) {
          this.chargeSteps(1);
          const key = (await this.evalLambdaExpr(args[1], [item])) as string;
          const bucket = groups.get(key) ?? [];
          bucket.push(deepCloneSpl(item));
          groups.set(key, bucket);
        }
        const obj = makeSplObject(groups.entries());
        this.checkMemory(logicalSizeBytes(obj));
        return obj;
      }
      default:
        throw new SplTrapError("VM_INVARIANT_VIOLATION", `Unknown higher-order seq builtin '${id}'`);
    }
  }

  private async invokeEffect(
    kind: EffectKind,
    target: string,
    args: SplObject,
    validateOk: (rawVal: unknown) => { ok: true; value: SplValue } | { ok: false; message: string },
    schemaErrorCode: string,
    extra: { schema?: JsonSchema; decideOptions?: string[] } = {}
  ): Promise<SplValue> {
    if (this.effects.length >= this.limits.max_effects_total) {
      throw new SplTrapError(
        "LIMIT_EXCEEDED",
        `Total effects limit exceeded (${this.limits.max_effects_total})`
      );
    }
    const kindLimit = this.limits.max_effects_by_kind[kind];
    if (this.effectsByKind[kind] >= kindLimit) {
      throw new SplTrapError("LIMIT_EXCEEDED", `Effect limit for '${kind}' exceeded (${kindLimit})`);
    }

    const seq = this.effects.length;
    const liveArgs = deepCloneSpl(args) as SplObject;
    const traceArgs = redactEffectArgsForTrace(kind, liveArgs);

    // Replay check
    if (seq < this.replayLog.length) {
      const recorded = this.replayLog[seq];
      const recordedRedactedArgs = redactEffectArgsForTrace(recorded.kind, recorded.args);
      const expectedSig = canonicalJsonStringify({ seq, kind, target, args: traceArgs });
      const recordedSig = canonicalJsonStringify({
        seq: recorded.seq,
        kind: recorded.kind,
        target: recorded.target,
        args: recordedRedactedArgs,
      });
      if (expectedSig !== recordedSig) {
        throw new SplTrapError(
          "REPLAY_DIVERGENCE",
          `Replay divergence at effect #${seq}: emitted ${expectedSig}, log has ${recordedSig}`
        );
      }

      if (this.options.onEffectStart) {
        await this.options.onEffectStart({
          seq,
          kind,
          target,
          args: deepCloneSpl(traceArgs) as SplObject,
          replayed: true,
        });
      }

      this.effectsByKind[kind]++;
      if (recorded.outcome.status === "ok") {
        const vRes = validateOk(recorded.outcome.value);
        if (!vRes.ok) {
          throw new SplTrapError("REPLAY_DIVERGENCE", `Recorded effect #${seq} value failed validation: ${vRes.message}`);
        }
        const normalizedRec: EffectRecord = {
          seq,
          kind,
          target,
          args: traceArgs,
          outcome: {
            status: "ok",
            value: vRes.value,
            ...(recorded.outcome.decision_scores
              ? { decision_scores: { ...recorded.outcome.decision_scores } }
              : {}),
            ...(recorded.outcome.confidence !== undefined
              ? { confidence: normalizeFloat(recorded.outcome.confidence) }
              : {}),
          },
          ...(recorded.non_normative_meta ? { non_normative_meta: recorded.non_normative_meta } : {}),
        };
        this.effects.push(normalizedRec);
        return vRes.value;
      } else {
        const errCheck = validateRuntimeValue(recorded.outcome.error, T_ERROR, "effect.error");
        if (!errCheck.ok) {
          throw new SplTrapError("REPLAY_DIVERGENCE", `Recorded effect #${seq} error invalid: ${errCheck.message}`);
        }
        const errVal = errCheck.value as unknown as SplErrorValue;
        this.effects.push({
          seq,
          kind,
          target,
          args: traceArgs,
          outcome: { status: "error", error: errVal },
          ...(recorded.non_normative_meta ? { non_normative_meta: recorded.non_normative_meta } : {}),
        });
        throw new SplRecoverableError(errVal.code, errVal.message, errVal.retryable, errVal.details);
      }
    }

    if (this.replayMode === "strict_replay") {
      throw new SplTrapError(
        "REPLAY_DIVERGENCE",
        `Strict replay log exhausted before effect #${seq} (${kind}:${target})`
      );
    }

    if (!this.options.dispatcher) {
      throw new SplTrapError("VM_INVARIANT_VIOLATION", `No EffectDispatcher configured for live effect '${kind}:${target}'`);
    }

    if (this.options.onEffectStart) {
      await this.options.onEffectStart({
        seq,
        kind,
        target,
        args: deepCloneSpl(traceArgs) as SplObject,
        replayed: false,
      });
    }

    this.effectsByKind[kind]++;
    const dispatched = await this.options.dispatcher.dispatch({
      seq,
      kind,
      target,
      args: liveArgs,
      schema: extra.schema,
      decideOptions: extra.decideOptions,
    });

    if (dispatched.outcome.status === "ok") {
      const vRes = validateOk(dispatched.outcome.value);
      if (!vRes.ok) {
        const recErr = new SplRecoverableError(schemaErrorCode, vRes.message, kind === "model.ask");
        const rec: EffectRecord = {
          seq,
          kind,
          target,
          args: traceArgs,
          outcome: { status: "error", error: recErr.errObj },
          ...(dispatched.non_normative_meta ? { non_normative_meta: dispatched.non_normative_meta } : {}),
        };
        this.effects.push(rec);
        if (this.options.onEffectRecorded) await this.options.onEffectRecorded(rec);
        throw recErr;
      }

      const normScores = dispatched.outcome.decision_scores
        ? Object.fromEntries(
            Object.entries(dispatched.outcome.decision_scores)
              .sort((a, b) => compareCodePoints(a[0], b[0]))
              .map(([k, v]) => [k, normalizeFloat(v)])
          )
        : undefined;

      const rec: EffectRecord = {
        seq,
        kind,
        target,
        args: traceArgs,
        outcome: {
          status: "ok",
          value: vRes.value,
          ...(normScores ? { decision_scores: normScores } : {}),
          ...(dispatched.outcome.confidence !== undefined
            ? { confidence: normalizeFloat(dispatched.outcome.confidence) }
            : {}),
        },
        ...(dispatched.non_normative_meta ? { non_normative_meta: dispatched.non_normative_meta } : {}),
      };
      this.effects.push(rec);
      if (this.options.onEffectRecorded) await this.options.onEffectRecorded(rec);
      return vRes.value;
    } else {
      const errObj = dispatched.outcome.error;
      const recErr = new SplRecoverableError(
        errObj.code,
        errObj.message,
        Boolean(errObj.retryable),
        errObj.details ?? null
      );
      const rec: EffectRecord = {
        seq,
        kind,
        target,
        args: traceArgs,
        outcome: { status: "error", error: recErr.errObj },
        ...(dispatched.non_normative_meta ? { non_normative_meta: dispatched.non_normative_meta } : {}),
      };
      this.effects.push(rec);
      if (this.options.onEffectRecorded) await this.options.onEffectRecorded(rec);
      throw recErr;
    }
  }
}

const SENSITIVE_TRACE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
]);

export function redactEffectArgsForTrace(kind: EffectKind, args: SplObject): SplObject {
  const copy = deepCloneSpl(args) as SplObject;
  if (kind === "web.fetch" && copy.headers && typeof copy.headers === "object" && !Array.isArray(copy.headers)) {
    const hdrs = copy.headers as SplObject;
    const entries: Array<[string, SplValue]> = [];
    for (const [k, v] of Object.entries(hdrs)) {
      entries.push([k, SENSITIVE_TRACE_HEADERS.has(k.toLowerCase()) ? "[REDACTED]" : v]);
    }
    copy.headers = makeSplObject(entries);
  }
  return copy;
}

function caseLiteralValue(lit: CaseLiteral): SplValue {
  return lit.value;
}
