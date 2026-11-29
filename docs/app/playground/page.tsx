import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { InteractiveTranslator } from "@/components/InteractiveTranslator";

export const metadata = {
  title: "SPL v5 Playground — Translate Natural Language to Bytecode",
  description:
    "Interactive SPL v5 playground powered by gpt-6-luna Lark CFG, live web search & fetch, canonical SPLB 5 bytecode, and deterministic VM strict replay.",
};

export default function PlaygroundPage() {
  return (
    <div className="bg-swiss-grid min-h-[calc(100vh-8rem)]">
      <div className="mx-auto max-w-6xl px-6 py-10">
        <div className="mb-8 flex flex-col justify-between gap-4 border-b border-neutral-950 pb-6 sm:flex-row sm:items-end">
          <div>
            <Link
              href="/"
              className="mb-3 inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-neutral-500 transition hover:text-red-600"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back to Overview
            </Link>
            <h1 className="text-3xl font-black tracking-tight text-neutral-950 sm:text-4xl">
              SPL v5 <span className="text-red-600">Playground</span>
            </h1>
            <p className="mt-2 max-w-2xl text-sm text-neutral-600">
              Write plain-English workflow instructions, translate live via{" "}
              <code className="font-semibold text-neutral-950">gpt-6-luna</code> Lark CFG, inspect generated{" "}
              <code className="font-semibold text-neutral-950">.spl</code> and canonical{" "}
              <code className="font-semibold text-neutral-950">SPLB 5</code> bytecode, and execute on the deterministic
              stack VM with live <code className="font-semibold text-neutral-950">web.search</code> &amp;{" "}
              <code className="font-semibold text-neutral-950">web.fetch</code>.
            </p>
          </div>
          <div className="font-mono text-[11px] uppercase tracking-wider text-neutral-500">
            Sandbox: <span className="font-bold text-neutral-950">Web + LLM</span> ·{" "}
            <span className="font-bold text-red-600">FS &amp; Shell Restricted</span>
          </div>
        </div>

        <InteractiveTranslator />
      </div>
    </div>
  );
}
