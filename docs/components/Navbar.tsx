"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowRight, Github, Play } from "lucide-react";

const GITHUB_URL = "https://github.com/dgawlik/semantic-prompt-language";

export function Navbar() {
  const pathname = usePathname();

  return (
    <header className="sticky top-0 z-50 border-b border-neutral-950 bg-white/95 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
        <Link href="/" className="group flex items-center gap-3">
          <span className="inline-flex h-8 w-8 items-center justify-center bg-neutral-950 font-mono text-xs font-bold tracking-tight text-white transition group-hover:bg-red-600">
            S5
          </span>
          <div className="flex items-baseline gap-2">
            <span className="text-sm font-bold tracking-tight text-neutral-950">SPL</span>
            <span className="border border-red-600 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-red-600">
              v5
            </span>
          </div>
        </Link>

        <nav className="flex items-center gap-1 sm:gap-2">
          <Link
            href="/"
            className={`px-3 py-1.5 font-mono text-xs font-medium uppercase tracking-wider transition ${
              pathname === "/"
                ? "border-b-2 border-red-600 text-neutral-950"
                : "text-neutral-500 hover:text-neutral-950"
            }`}
          >
            Overview
          </Link>
          <Link
            href="/docs"
            className={`px-3 py-1.5 font-mono text-xs font-medium uppercase tracking-wider transition ${
              pathname === "/docs"
                ? "border-b-2 border-red-600 text-neutral-950"
                : "text-neutral-500 hover:text-neutral-950"
            }`}
          >
            Docs
          </Link>
          <Link
            href="/playground"
            className={`px-3 py-1.5 font-mono text-xs font-medium uppercase tracking-wider transition ${
              pathname === "/playground"
                ? "border-b-2 border-red-600 text-neutral-950"
                : "text-neutral-500 hover:text-neutral-950"
            }`}
          >
            Playground
          </Link>
          <a
            href={GITHUB_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="GitHub Repository"
            className="inline-flex items-center gap-1.5 border border-neutral-300 px-2.5 py-1.5 font-mono text-xs font-medium text-neutral-800 transition hover:border-neutral-950 hover:text-neutral-950"
          >
            <Github className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">GitHub</span>
          </a>
          <Link
            href="/playground"
            className="ml-1 inline-flex items-center gap-1.5 bg-red-600 px-3.5 py-1.5 font-mono text-xs font-semibold uppercase tracking-wider text-white transition hover:bg-neutral-950"
          >
            <Play className="h-3 w-3 fill-current" />
            <span className="hidden sm:inline">Try Live</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </nav>
      </div>
    </header>
  );
}
