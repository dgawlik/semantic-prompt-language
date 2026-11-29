export function PipelineDiagram() {
  return (
    <div className="overflow-x-auto border border-neutral-950 bg-white p-4 sm:p-6">
      <div className="mb-3 flex items-center justify-between border-b border-neutral-200 pb-2">
        <span className="font-mono text-[11px] font-bold uppercase tracking-widest text-neutral-950">
          FIG 01 — COMPILATION &amp; DETERMINISM BOUNDARY
        </span>
        <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-red-600">
          PROBABILISTIC → DETERMINISTIC
        </span>
      </div>
      <svg
        viewBox="0 0 960 230"
        className="h-auto w-full min-w-[700px]"
        role="img"
        aria-label="SPL v5 compilation and determinism boundary diagram"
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
          NON-DETERMINISTIC SYNTHESIS ZONE
        </text>

        <rect x="478" y="14" width="474" height="202" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <text x="492" y="34" fill="#0a0a0a" fontSize="10" fontFamily="monospace" fontWeight="700">
          DETERMINISTIC EXECUTION &amp; REPLAY ZONE
        </text>

        {/* Red Determinism Boundary Line */}
        <line x1="465" y1="6" x2="465" y2="224" stroke="#dc2626" strokeWidth="2" strokeDasharray="6 4" />
        <rect x="397" y="196" width="136" height="18" fill="#dc2626" />
        <text x="465" y="208" textAnchor="middle" fill="#ffffff" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          DETERMINISM BOUNDARY
        </text>

        {/* Box 1: Prose + Catalog */}
        <rect x="24" y="56" width="170" height="92" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="24" y="56" width="170" height="22" fill="#0a0a0a" />
        <text x="34" y="71" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          01 / INPUT
        </text>
        <text x="34" y="98" fill="#0a0a0a" fontSize="12" fontWeight="700">
          Prose + Catalog
        </text>
        <text x="34" y="116" fill="#525252" fontSize="10" fontFamily="monospace">
          workflow.txt
        </text>
        <text x="34" y="132" fill="#525252" fontSize="10" fontFamily="monospace">
          catalog.json (caps)
        </text>

        {/* Arrow 1 -> 2 */}
        <line x1="194" y1="102" x2="232" y2="102" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-black)" />

        {/* Box 2: Lark CFG + Static Check */}
        <rect x="234" y="56" width="202" height="92" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="234" y="56" width="202" height="22" fill="#0a0a0a" />
        <text x="244" y="71" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          02 / TRANSLATE + CHECK
        </text>
        <text x="244" y="98" fill="#0a0a0a" fontSize="12" fontWeight="700">
          Lark CFG + Checker
        </text>
        <text x="244" y="116" fill="#525252" fontSize="10" fontFamily="monospace">
          gpt-6-luna · spl_v5.lark
        </text>
        <text x="244" y="132" fill="#525252" fontSize="10" fontFamily="monospace">
          Types, nullability, CAPS
        </text>

        {/* Repair Loop Arc */}
        <path
          d="M 390 148 L 390 174 L 278 174 L 278 152"
          fill="none"
          stroke="#dc2626"
          strokeWidth="1.5"
          markerEnd="url(#arr-red)"
        />
        <text x="334" y="187" textAnchor="middle" fill="#dc2626" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          COMPILE-REPAIR LOOP (DIAGNOSTICS)
        </text>

        {/* Arrow 2 -> 3 across boundary */}
        <line x1="436" y1="102" x2="494" y2="102" stroke="#dc2626" strokeWidth="2" markerEnd="url(#arr-red)" />

        {/* Box 3: SPLB 5 Bytecode */}
        <rect x="496" y="56" width="194" height="92" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="496" y="56" width="194" height="22" fill="#dc2626" />
        <text x="506" y="71" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          03 / CANONICAL ARTIFACT
        </text>
        <text x="506" y="98" fill="#0a0a0a" fontSize="12" fontWeight="700">
          SPLB 5 Bytecode
        </text>
        <text x="506" y="116" fill="#525252" fontSize="10" fontFamily="monospace">
          Byte-identical UTF-8
        </text>
        <text x="506" y="132" fill="#525252" fontSize="10" fontFamily="monospace">
          CATALOG sha256 + CAPS
        </text>

        {/* Arrow 3 -> 4 */}
        <line x1="690" y1="102" x2="728" y2="102" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-black)" />

        {/* Box 4: Stack VM & Replay */}
        <rect x="730" y="56" width="206" height="92" fill="#0a0a0a" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="730" y="56" width="206" height="22" fill="#171717" />
        <text x="740" y="71" fill="#dc2626" fontSize="10" fontFamily="monospace" fontWeight="700">
          04 / STACK VM + REPLAY
        </text>
        <text x="740" y="98" fill="#ffffff" fontSize="12" fontWeight="700">
          Deterministic VM
        </text>
        <text x="740" y="116" fill="#d4d4d4" fontSize="10" fontFamily="monospace">
          Limits · Atomic State
        </text>
        <text x="740" y="132" fill="#d4d4d4" fontSize="10" fontFamily="monospace">
          Strict Offline Trace
        </text>

        {/* Replay verification callout */}
        <path
          d="M 833 148 L 833 176 L 593 176 L 593 152"
          fill="none"
          stroke="#0a0a0a"
          strokeWidth="1.25"
          strokeDasharray="4 3"
          markerEnd="url(#arr-black)"
        />
        <text x="713" y="189" textAnchor="middle" fill="#0a0a0a" fontSize="9.5" fontFamily="monospace" fontWeight="600">
          STRICT OFFLINE REPLAY (0 LIVE CALLS)
        </text>
      </svg>
    </div>
  );
}

export function VmSecurityDiagram() {
  return (
    <div className="overflow-x-auto border border-neutral-950 bg-white p-4 sm:p-6">
      <div className="mb-3 flex items-center justify-between border-b border-neutral-200 pb-2">
        <span className="font-mono text-[11px] font-bold uppercase tracking-widest text-neutral-950">
          FIG 02 — VM SANDBOX &amp; CAPABILITY BOUNDARIES
        </span>
        <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-red-600">
          CATCHABLE ERRORS VS. UNCATCHABLE TRAPS
        </span>
      </div>
      <svg
        viewBox="0 0 960 260"
        className="h-auto w-full min-w-[700px]"
        role="img"
        aria-label="SPL v5 VM sandbox and capability boundaries diagram"
      >
        <defs>
          <marker id="arr-b2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#0a0a0a" />
          </marker>
          <marker id="arr-r2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#dc2626" />
          </marker>
        </defs>

        {/* Layer 1: Load-Time Gate */}
        <rect x="16" y="16" width="210" height="228" fill="#fafafa" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="16" y="16" width="210" height="26" fill="#0a0a0a" />
        <text x="28" y="33" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          LOAD-TIME GATE (PC 0000)
        </text>
        <text x="28" y="66" fill="#0a0a0a" fontSize="11" fontWeight="700">
          1. Catalog SHA-256
        </text>
        <text x="28" y="82" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Matches host catalog hash
        </text>
        <line x1="28" y1="96" x2="212" y2="96" stroke="#e5e5e5" />
        <text x="28" y="118" fill="#0a0a0a" fontSize="11" fontWeight="700">
          2. CAPS Authorization
        </text>
        <text x="28" y="134" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Every opcode cap audited
        </text>
        <line x1="28" y1="148" x2="212" y2="148" stroke="#e5e5e5" />
        <text x="28" y="170" fill="#0a0a0a" fontSize="11" fontWeight="700">
          3. Input &amp; State Types
        </text>
        <text x="28" y="186" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Closed schema validation
        </text>
        <rect x="28" y="206" width="186" height="24" fill="#fef2f2" stroke="#dc2626" strokeWidth="1" />
        <text x="121" y="222" textAnchor="middle" fill="#dc2626" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          MISMATCH → REJECT LOAD
        </text>

        {/* Arrow Gate -> VM */}
        <line x1="226" y1="130" x2="262" y2="130" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-b2)" />

        {/* Layer 2: VM Core */}
        <rect x="264" y="16" width="320" height="228" fill="#ffffff" stroke="#0a0a0a" strokeWidth="2" />
        <rect x="264" y="16" width="320" height="26" fill="#0a0a0a" />
        <text x="276" y="33" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          STACK VM CORE (OWNER OF CONTROL FLOW)
        </text>

        <rect x="280" y="56" width="288" height="48" fill="#fafafa" stroke="#d4d4d4" />
        <text x="292" y="74" fill="#0a0a0a" fontSize="11" fontWeight="700">
          Deterministic Limits &amp; Checked Math
        </text>
        <text x="292" y="92" fill="#525252" fontSize="9.5" fontFamily="monospace">
          max_steps · max_memory · i64 · finite f64
        </text>

        <rect x="280" y="114" width="288" height="48" fill="#fafafa" stroke="#d4d4d4" />
        <text x="292" y="132" fill="#0a0a0a" fontSize="11" fontWeight="700">
          Value Isolation &amp; Transactional State
        </text>
        <text x="292" y="150" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Copy-on-mutation · Atomic commit on exit
        </text>

        {/* Uncatchable Trap Bar */}
        <rect x="280" y="176" width="288" height="54" fill="#dc2626" />
        <text x="292" y="196" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          UNCATCHABLE TRAPS (BYPASS try/catch)
        </text>
        <text x="292" y="213" fill="#fee2e2" fontSize="9.5" fontFamily="monospace">
          LIMIT_EXCEEDED · NUM_OVERFLOW · REPLAY_DIVERGENCE
        </text>
        <text x="292" y="224" fill="#ffffff" fontSize="9" fontFamily="monospace">
          → Immediate halt + durable state rollback
        </text>

        {/* Arrow VM -> Effects */}
        <line x1="584" y1="86" x2="622" y2="86" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-b2)" />
        <line x1="584" y1="196" x2="622" y2="196" stroke="#dc2626" strokeWidth="1.5" strokeDasharray="4 3" markerEnd="url(#arr-r2)" />

        {/* Layer 3: Allowed Effect Adapters */}
        <rect x="624" y="16" width="320" height="140" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="624" y="16" width="320" height="24" fill="#0a0a0a" />
        <text x="636" y="32" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          SANDBOXED LEAF EFFECTS (PLAYGROUND)
        </text>
        <text x="636" y="60" fill="#0a0a0a" fontSize="10.5" fontFamily="monospace" fontWeight="700">
          ✓ model.ask / model.decide
        </text>
        <text x="650" y="75" fill="#525252" fontSize="9.5" fontFamily="monospace">
          gpt-6-luna · Strict JSON Schema boundary
        </text>
        <text x="636" y="98" fill="#0a0a0a" fontSize="10.5" fontFamily="monospace" fontWeight="700">
          ✓ web.search / web.fetch
        </text>
        <text x="650" y="113" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Always-on SSRF private-IP &amp; byte caps
        </text>
        <rect x="636" y="124" width="296" height="22" fill="#fafafa" stroke="#d4d4d4" />
        <text x="784" y="138" textAnchor="middle" fill="#0a0a0a" fontSize="9.5" fontFamily="monospace">
          Schema/HTTP failures → catchable Error (try/catch)
        </text>

        {/* Restricted Box */}
        <rect x="624" y="168" width="320" height="76" fill="#fef2f2" stroke="#dc2626" strokeWidth="1.5" />
        <text x="636" y="188" fill="#dc2626" fontSize="10" fontFamily="monospace" fontWeight="700">
          ✕ RESTRICTED IN WEB PLAYGROUND
        </text>
        <text x="636" y="208" fill="#7f1d1d" fontSize="10" fontFamily="monospace">
          fs.* · shell.run · tool.* · mcp.*
        </text>
        <text x="636" y="228" fill="#991b1b" fontSize="9.5" fontFamily="monospace">
          Rejected statically at compile time (E_UNKNOWN_CAPABILITY)
        </text>
      </svg>
    </div>
  );
}

export function VmArchitectureDiagram() {
  return (
    <div className="overflow-x-auto border border-neutral-950 bg-white p-4 sm:p-6">
      <div className="mb-3 flex items-center justify-between border-b border-neutral-200 pb-2">
        <span className="font-mono text-[11px] font-bold uppercase tracking-widest text-neutral-950">
          FIG 03 — TWO-STAGE PIPELINE &amp; NATIVE RUST VM RUNTIME
        </span>
        <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-red-600">
          STAGE 1: COMPILE → STAGE 2: EXECUTE (SPL-VM)
        </span>
      </div>
      <svg
        viewBox="0 0 960 270"
        className="h-auto w-full min-w-[720px]"
        role="img"
        aria-label="Two-stage compilation and native Rust spl-vm execution architecture diagram"
      >
        <defs>
          <marker id="arr-vm-b" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#0a0a0a" />
          </marker>
          <marker id="arr-vm-r" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#dc2626" />
          </marker>
        </defs>

        {/* Stage 1 Zone */}
        <rect x="8" y="14" width="290" height="242" fill="#fafafa" stroke="#d4d4d4" strokeWidth="1" />
        <text x="20" y="34" fill="#737373" fontSize="10" fontFamily="monospace" fontWeight="700">
          STAGE 1 — BUILD TIME
        </text>

        <rect x="24" y="48" width="258" height="72" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="24" y="48" width="258" height="22" fill="#0a0a0a" />
        <text x="34" y="63" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          INPUT TEXT + CATALOG
        </text>
        <text x="34" y="88" fill="#0a0a0a" fontSize="11.5" fontWeight="700">
          Prose (.txt) or SPL (.spl)
        </text>
        <text x="34" y="106" fill="#525252" fontSize="9.5" fontFamily="monospace">
          Lark CFG + Static Type/Caps Check
        </text>

        <line x1="153" y1="120" x2="153" y2="146" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-vm-b)" />

        <rect x="24" y="148" width="258" height="92" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="24" y="148" width="258" height="22" fill="#dc2626" />
        <text x="34" y="163" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          SPLB 6 BYTECODE (.splb)
        </text>
        <text x="34" y="188" fill="#0a0a0a" fontSize="11.5" fontWeight="700">
          Canonical UTF-8 Artifact
        </text>
        <text x="34" y="206" fill="#525252" fontSize="9.5" fontFamily="monospace">
          CATALOG sha256 · CAPS [...]
        </text>
        <text x="34" y="222" fill="#525252" fontSize="9.5" fontFamily="monospace">
          TYPES pool · SCHEMAS · FN code
        </text>

        {/* Trust Boundary */}
        <line x1="316" y1="6" x2="316" y2="262" stroke="#dc2626" strokeWidth="2" strokeDasharray="6 4" />
        <rect x="256" y="242" width="120" height="18" fill="#dc2626" />
        <text x="316" y="254" textAnchor="middle" fill="#ffffff" fontSize="9" fontFamily="monospace" fontWeight="700">
          TRUST BOUNDARY
        </text>

        {/* Arrow across boundary */}
        <line x1="282" y1="194" x2="346" y2="194" stroke="#dc2626" strokeWidth="2" markerEnd="url(#arr-vm-r)" />

        {/* Stage 2 Zone */}
        <rect x="334" y="14" width="618" height="242" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <text x="348" y="34" fill="#0a0a0a" fontSize="10" fontFamily="monospace" fontWeight="700">
          STAGE 2 — NATIVE RUST BINARY (spl-vm)
        </text>

        {/* Verifier Box */}
        <rect x="348" y="48" width="182" height="192" fill="#fafafa" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="348" y="48" width="182" height="22" fill="#0a0a0a" />
        <text x="358" y="63" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          1. STATIC VERIFIER
        </text>
        <text x="358" y="90" fill="#0a0a0a" fontSize="10.5" fontWeight="700">
          4-Phase Gate (PC 0000)
        </text>
        <text x="358" y="110" fill="#525252" fontSize="9.5" fontFamily="monospace">
          • SPLB 6 syntax &amp; pools
        </text>
        <text x="358" y="128" fill="#525252" fontSize="9.5" fontFamily="monospace">
          • CATALOG sha256 match
        </text>
        <text x="358" y="146" fill="#525252" fontSize="9.5" fontFamily="monospace">
          • Bijective CAPS + mounts
        </text>
        <text x="358" y="164" fill="#525252" fontSize="9.5" fontFamily="monospace">
          • CFG, stack &amp; type check
        </text>
        <rect x="358" y="182" width="162" height="44" fill="#fef2f2" stroke="#dc2626" strokeWidth="1" />
        <text x="439" y="201" textAnchor="middle" fill="#dc2626" fontSize="9" fontFamily="monospace" fontWeight="700">
          NO SOURCE REQUIRED
        </text>
        <text x="439" y="216" textAnchor="middle" fill="#991b1b" fontSize="9" fontFamily="monospace">
          Rejects before PC 0000
        </text>

        {/* Arrow Verifier -> Core */}
        <line x1="530" y1="144" x2="554" y2="144" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-vm-b)" />

        {/* VM Engine Box */}
        <rect x="556" y="48" width="174" height="192" fill="#0a0a0a" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="556" y="48" width="174" height="22" fill="#171717" />
        <text x="566" y="63" fill="#dc2626" fontSize="10" fontFamily="monospace" fontWeight="700">
          2. STACK VM CORE
        </text>
        <text x="566" y="90" fill="#ffffff" fontSize="10.5" fontWeight="700">
          Deterministic Engine
        </text>
        <text x="566" y="110" fill="#d4d4d4" fontSize="9.5" fontFamily="monospace">
          • Checked i64 / finite f64
        </text>
        <text x="566" y="128" fill="#d4d4d4" fontSize="9.5" fontFamily="monospace">
          • CoW values (Arc)
        </text>
        <text x="566" y="146" fill="#d4d4d4" fontSize="9.5" fontFamily="monospace">
          • Built-ins + log(...)
        </text>
        <text x="566" y="164" fill="#d4d4d4" fontSize="9.5" fontFamily="monospace">
          • Logical limits &amp; traps
        </text>
        <text x="566" y="182" fill="#d4d4d4" fontSize="9.5" fontFamily="monospace">
          • Atomic state + WAL
        </text>
        <rect x="566" y="198" width="154" height="30" fill="#dc2626" />
        <text x="643" y="217" textAnchor="middle" fill="#ffffff" fontSize="9" fontFamily="monospace" fontWeight="700">
          EAGER STDERR + TRACE
        </text>

        {/* Arrow Core -> Effects */}
        <line x1="730" y1="144" x2="754" y2="144" stroke="#0a0a0a" strokeWidth="1.5" markerEnd="url(#arr-vm-b)" />

        {/* Built-in Effect Runtime Box */}
        <rect x="756" y="48" width="182" height="192" fill="#ffffff" stroke="#0a0a0a" strokeWidth="1.5" />
        <rect x="756" y="48" width="182" height="22" fill="#0a0a0a" />
        <text x="766" y="63" fill="#ffffff" fontSize="10" fontFamily="monospace" fontWeight="700">
          3. EFFECT OPCODES
        </text>
        <text x="766" y="90" fill="#dc2626" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          EFF_ASK / EFF_DECIDE
        </text>
        <text x="766" y="104" fill="#525252" fontSize="9" fontFamily="monospace">
          OpenAI HTTP (rustls)
        </text>
        <text x="766" y="124" fill="#dc2626" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          EFF_FS / EFF_SHELL
        </text>
        <text x="766" y="138" fill="#525252" fontSize="9" fontFamily="monospace">
          cap-std · argv-only exec
        </text>
        <text x="766" y="158" fill="#dc2626" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          EFF_WEB_SEARCH / FETCH
        </text>
        <text x="766" y="172" fill="#525252" fontSize="9" fontFamily="monospace">
          DNS-pinned SSRF guard
        </text>
        <text x="766" y="192" fill="#dc2626" fontSize="9.5" fontFamily="monospace" fontWeight="700">
          EFF_MCP_TOOL / JS_TOOL
        </text>
        <text x="766" y="206" fill="#525252" fontSize="9" fontFamily="monospace">
          MCP stdio/HTTP · JSON-RPC
        </text>
      </svg>
    </div>
  );
}
