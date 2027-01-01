import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { InteractiveTranslator } from "@/components/InteractiveTranslator";

export const metadata = {
  title: "SPL v6 Playground — Typecheck, Audit, Compile & Run SPL Live",
  description:
    "Interactive SPL v6 compiler playground: test Algebraic Subtyping, Pony/Pyret flat operators, inferred effects, with_effects unit tests, and inspect emitted ESM JS & TypeScript .d.ts.",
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
              SPL v6 <span className="text-red-600">Playground</span>
            </h1>
            <p className="mt-2 max-w-2xl text-sm text-neutral-600">
              Edit SPL v6 source live, inspect Algebraic Subtyping signatures and inferred effect manifests, view
              generated <code className="font-semibold text-neutral-950">ESM JS + .d.ts</code>, and execute{" "}
              <code className="font-semibold text-neutral-950">main()</code> + embedded{" "}
              <code className="font-semibold text-neutral-950">test</code> blocks in a denied-by-default effect sandbox.
            </p>
          </div>
          <div className="font-mono text-[11px] uppercase tracking-wider text-neutral-500">
            Runtime: <span className="font-bold text-neutral-950">Zero-Dep SPL v6</span> ·{" "}
            <span className="font-bold text-red-600">No API Key Required</span>
          </div>
        </div>

        <InteractiveTranslator />
      </div>
    </div>
  );
}
