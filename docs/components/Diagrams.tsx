export function PipelineDiagram() {
  return (
    <div className="overflow-x-auto border border-neutral-950 bg-white p-4 sm:p-6">
      <div className="mb-3 flex items-center justify-between border-b border-neutral-200 pb-2">
        <span className="font-mono text-[11px] font-bold uppercase tracking-widest text-neutral-950">
          FIG 01 — SPL v6 COMPILATION &amp; RUNTIME PIPELINE
        </span>
        <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-red-600">
          SPL + JS/TS DEPS → VERIFIED ESM / .D.TS / WASM
        </span>
      </div>
      <svg
        viewBox="0 0 960 230"
        className="h-auto w-full min-w-[700px]"
        role="img"
        aria-label="SPL v6 compilation and runtime pipeline diagram"
      >
        <defs>
          <marker id="arr-black" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#0a0a0a" />
          </marker>
          <marker id="arr-red" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#dc2626" />
          </marker>
        </defs>

        {/* Zone backgrounds */}
        <rect x="8" y="14" width="444" height="202" fill="#fafafa" stroke="#e5e5e5" strokeWidth="1" />
        <text x="20" y="34" fill="#737373" fontSize="10" fontFamily="monospace" fontWeight="700">
          STATIC VERIFICATION &amp; PACKAGE LINKING ZONE
        </text>

        <rect x="478" y="14" width="474" height="202" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <text x="492" y="34" fill="#0a0a0a" fontSize="10" fontFamily="monospace" fontWeight="700">
          SOUND CODEGEN, TEST SANDBOX &amp; TARGET EXECUTION ZONE
        </text>

        {/* Red Soundness Boundary Line */}
        <line x1="465" y1="6" x2="465" y2="224" stroke="#dc2626" strokeWidth="2" strokeDasharray="6 4" />
        <rect x="395" y="196" width="140" height="18" fill="#dc2626" />
        <text x="465" y="208" textAnchor="middle" fill="#ffffff" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          100% SOUNDNESS GATE
        </text>

        {/* Box 1: SPL Sources + Deps */}
        <rect x="24" y="56" width="176" height="92" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="24" y="56" width="176" height="22" fill="#0a0a0a" />
        <text x="34" y="71" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          01 / PACKAGE GRAPH
        </text>
        <text x="34" y="98" fill="#0a0a0a" fontSize="12" fontWeight="700">
          SPL + JS/TS Deps
        </text>
        <text x="34" y="116" fill="#525252" fontSize="10" fontFamily="monospace">
          spl.toml · spl.lock
        </text>
        <text x="34" y="132" fill="#525252" fontSize="10" fontFamily="monospace">
          folders · GitHub · .zip
        </text>

        {/* Arrow 1 -> 2 */}
        <line x1="200" y1="102" x2="232" y2="102" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-black)" />

        {/* Box 2: Algebraic Subtyping + Effects */}
        <rect x="234" y="56" width="204" height="92" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="234" y="56" width="204" height="22" fill="#0a0a0a" />
        <text x="244" y="71" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          02 / CHECK + AUDIT
        </text>
        <text x="244" y="98" fill="#0a0a0a" fontSize="12" fontWeight="700">
          Biunification + Effects
        </text>
        <text x="244" y="116" fill="#525252" fontSize="10" fontFamily="monospace">
          Flat ops · Value Restr.
        </text>
        <text x="244" y="132" fill="#525252" fontSize="10" fontFamily="monospace">
          Exhaustive match · FX
        </text>

        {/* LLM Skill Feedback Loop */}
        <path
          d="M 390 148 L 390 174 L 278 174 L 278 152"
          fill="none"
          stroke="#dc2626"
          strokeWidth="1.5"
          markerEnd="url(#arr-red)"
        />
        <text x="334" y="187" textAnchor="middle" fill="#dc2626" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          spl context + SKILL.md + spl check
        </text>

        {/* Arrow 2 -> 3 across boundary */}
        <line x1="438" y1="102" x2="494" y2="102" stroke="#dc2626" strokeWidth="2" markerEnd="url(#arr-red)" />

        {/* Box 3: Uniform JS/TS Codegen */}
        <rect x="496" y="56" width="198" height="92" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="496" y="56" width="198" height="22" fill="#dc2626" />
        <text x="506" y="71" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          03 / CODEGEN
        </text>
        <text x="506" y="98" fill="#0a0a0a" fontSize="12" fontWeight="700">
          ESM JS + .d.ts + Manifest
        </text>
        <text x="506" y="116" fill="#525252" fontSize="10" fontFamily="monospace">
          Auto-async + $async HOF
        </text>
        <text x="506" y="132" fill="#525252" fontSize="10" fontFamily="monospace">
          FromJs/ToJs FFI wraps
        </text>

        {/* Arrow 3 -> 4 */}
        <line x1="694" y1="102" x2="728" y2="102" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-black)" />

        {/* Box 4: Safe Core Runtime & WASM */}
        <rect x="730" y="56" width="206" height="92" fill="#0a0a0a" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="730" y="56" width="206" height="22" fill="#171717" />
        <text x="740" y="71" fill="#dc2626" fontSize="10" fontFamily="monospace" fontWeight="700">
          04 / RUNTIME TARGETS
        </text>
        <text x="740" y="98" fill="#ffffff" fontSize="12" fontWeight="700">
          Node · Browser · WASM
        </text>
        <text x="740" y="116" fill="#d4d4d4" fontSize="10" fontFamily="monospace">
          [SPL_META] · Finite f64
        </text>
        <text x="740" y="132" fill="#d4d4d4" fontSize="10" fontFamily="monospace">
          Scoped __fx · game.wasm
        </text>

        {/* Test verification callout */}
        <path
          d="M 833 148 L 833 176 L 595 176 L 595 152"
          fill="none"
          stroke="#0a0a0a"
          strokeWidth="1.25"
          strokeDasharray="4 3"
          markerEnd="url(#arr-black)"
        />
        <text x="714" y="189" textAnchor="middle" fill="#0a0a0a" fontSize="9.5" fontFamily="monospace" fontWeight="600">
          DENIED-BY-DEFAULT TEST SANDBOX (with_effects MOCKS)
        </text>
      </svg>
    </div>
  );
}

export function RuntimeSecurityDiagram() {
  return (
    <div className="overflow-x-auto border border-neutral-950 bg-white p-4 sm:p-6">
      <div className="mb-3 flex items-center justify-between border-b border-neutral-200 pb-2">
        <span className="font-mono text-[11px] font-bold uppercase tracking-widest text-neutral-950">
          FIG 02 — 100% SOUND CORE &amp; CYCLE-SAFE FFI BOUNDARY
        </span>
        <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-red-600">
          OPTION/RESULT VS. UNCATCHABLE TRAPS
        </span>
      </div>
      <svg
        viewBox="0 0 960 260"
        className="h-auto w-full min-w-[700px]"
        role="img"
        aria-label="SPL v6 sound core runtime and FFI boundary diagram"
      >
        <defs>
          <marker id="arr-b2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#0a0a0a" />
          </marker>
          <marker id="arr-r2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#dc2626" />
          </marker>
        </defs>

        {/* Layer 1: Static Soundness Gate */}
        <rect x="16" y="16" width="214" height="228" fill="#fafafa" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="16" y="16" width="214" height="26" fill="#0a0a0a" />
        <text x="28" y="33" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          STATIC SOUNDNESS GATE
        </text>
        <text x="28" y="66" fill="#0a0a0a" fontSize="11" fontWeight="700">
          1. Invariance &amp; Polarity
        </text>
        <text x="28" y="82" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Array[T] inv · in/out rows
        </text>
        <line x1="28" y1="96" x2="216" y2="96" stroke="#e5e5e5" />
        <text x="28" y="118" fill="#0a0a0a" fontSize="11" fontWeight="700">
          2. Value Restriction
        </text>
        <text x="28" y="134" fill="#525252" fontSize="9.5" fontFamily="monospace">
          No poly mutable containers
        </text>
        <line x1="28" y1="148" x2="216" y2="148" stroke="#e5e5e5" />
        <text x="28" y="170" fill="#0a0a0a" fontSize="11" fontWeight="700">
          3. Coherence &amp; Match
        </text>
        <text x="28" y="186" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Exhaustive · Sealed builtins
        </text>
        <rect x="28" y="206" width="190" height="24" fill="#fef2f2" stroke="#dc2626" strokeWidth="1" />
        <text x="123" y="222" textAnchor="middle" fill="#dc2626" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          SOUNDNESS BUG → E_TYPE
        </text>

        {/* Arrow Gate -> Core Runtime */}
        <line x1="230" y1="130" x2="262" y2="130" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-b2)" />

        {/* Layer 2: Safe Core Runtime */}
        <rect x="264" y="16" width="320" height="228" fill="#ffffff" stroke="#0a0a0a" strokeWidth="2" />
        <rect x="264" y="16" width="320" height="26" fill="#0a0a0a" />
        <text x="276" y="33" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          SPL v6 SAFE CORE RUNTIME
        </text>

        <rect x="280" y="56" width="288" height="48" fill="#fafafa" stroke="#d4d4d4" />
        <text x="292" y="74" fill="#0a0a0a" fontSize="11" fontWeight="700">
          Finite Numbers &amp; Option[T] Indexing
        </text>
        <text x="292" y="92" fill="#525252" fontSize="9.5" fontFamily="monospace">
          No NaN/Infinity · -0→0 · arr[i]→Option[T]
        </text>

        <rect x="280" y="114" width="288" height="48" fill="#fafafa" stroke="#d4d4d4" />
        <text x="292" y="132" fill="#0a0a0a" fontSize="11" fontWeight="700">
          Zero-Wrapper Reflection &amp; Scoped __fx
        </text>
        <text x="292" y="150" fill="#525252" fontSize="9.5" fontFamily="monospace">
          [SPL_META] · ctor.construct → Result
        </text>

        {/* Uncatchable Trap Bar */}
        <rect x="280" y="176" width="288" height="54" fill="#dc2626" />
        <text x="292" y="196" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          UNCATCHABLE SplTrap (CLEAN HALT)
        </text>
        <text x="292" y="213" fill="#fee2e2" fontSize="9.5" fontFamily="monospace">
          DivisionByZero · NonFiniteNumber · UnmockedEffect
        </text>
        <text x="292" y="224" fill="#ffffff" fontSize="9" fontFamily="monospace">
          → Recoverable errors use Result[T, E] + ?
        </text>

        {/* Arrow Runtime -> FFI */}
        <line x1="584" y1="86" x2="622" y2="86" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-b2)" />
        <line x1="584" y1="196" x2="622" y2="196" stroke="#dc2626" strokeWidth="1.5" strokeDasharray="4 3" markerEnd="url(#arr-r2)" />

        {/* Layer 3: FFI & Archive Security */}
        <rect x="624" y="16" width="320" height="140" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="624" y="16" width="320" height="24" fill="#0a0a0a" />
        <text x="636" y="32" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          CYCLE-SAFE FromJs / ToJs BOUNDARY
        </text>
        <text x="636" y="60" fill="#0a0a0a" fontSize="10.5" fontFamily="monospace" fontWeight="700">
          ✓ Validating Export Wrappers
        </text>
        <text x="650" y="75" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Untrusted JS callers checked via FromJs
        </text>
        <text x="636" y="98" fill="#0a0a0a" fontSize="10.5" fontFamily="monospace" fontWeight="700">
          ✓ Memoized Deep-Clone &amp; JsRef[T]
        </text>
        <text x="650" y="113" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Blocks JS mutation leaks · Handles cycles
        </text>
        <rect x="636" y="124" width="296" height="22" fill="#fafafa" stroke="#d4d4d4" />
        <text x="784" y="138" textAnchor="middle" fill="#0a0a0a" fontSize="9.5" fontFamily="monospace">
          JS throws → Result::Err(FfiError)
        </text>

        {/* Archive & Effect Audit Box */}
        <rect x="624" y="168" width="320" height="76" fill="#fef2f2" stroke="#dc2626" strokeWidth="1.5" />
        <text x="636" y="188" fill="#dc2626" fontSize="10" fontFamily="monospace" fontWeight="700">
          ✓ PACKAGE &amp; EFFECT HARDENING
        </text>
        <text x="636" y="208" fill="#7f1d1d" fontSize="10" fontFamily="monospace">
          Zip-slip · Symlinks · Zip-bombs · spl.lock
        </text>
        <text x="636" y="228" fill="#991b1b" fontSize="9.5" fontFamily="monospace">
          spl audit --diff detects newly added dep effects
        </text>
      </svg>
    </div>
  );
}
