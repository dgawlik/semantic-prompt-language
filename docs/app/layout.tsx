import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { Navbar } from "@/components/Navbar";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "SPL v6 — Sound Algebraic-Subtyping Language for TS/JS & WebAssembly",
  description:
    "A 100% sound, LLM-friendly language with Algebraic Subtyping, Pony/Pyret flat operators, compiler-inferred mockable effects, runtime reflection, and seamless TypeScript/JavaScript & WebAssembly interop.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable}`}>
      <body className="min-h-screen bg-white text-neutral-950 selection:bg-red-600 selection:text-white">
        <Navbar />
        <main>{children}</main>
        <footer className="border-t border-neutral-950 bg-white py-10 text-xs text-neutral-600">
          <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-4 px-6 sm:flex-row">
            <div className="flex items-center gap-3">
              <span className="inline-flex h-6 w-6 items-center justify-center bg-neutral-950 font-mono text-[11px] font-bold text-white">
                S6
              </span>
              <span className="font-semibold text-neutral-950">SPL v6</span>
              <span className="text-neutral-300">/</span>
              <span className="font-mono text-neutral-500">Algebraic Subtyping · TS/JS · WASM</span>
            </div>
            <div className="flex flex-wrap items-center gap-6 font-mono text-neutral-600">
              <a href="/" className="transition hover:text-red-600">
                Overview
              </a>
              <a href="/docs" className="transition hover:text-red-600">
                Docs
              </a>
              <a href="/playground" className="transition hover:text-red-600">
                Playground
              </a>
              <a
                href="https://github.com/dgawlik/semantic-prompt-language/blob/main/SPEC.md"
                target="_blank"
                rel="noopener noreferrer"
                className="transition hover:text-red-600"
              >
                SPEC.md
              </a>
              <a
                href="https://github.com/dgawlik/semantic-prompt-language/blob/main/RUNTIME.md"
                target="_blank"
                rel="noopener noreferrer"
                className="transition hover:text-red-600"
              >
                RUNTIME.md
              </a>
              <a
                href="https://github.com/dgawlik/semantic-prompt-language"
                target="_blank"
                rel="noopener noreferrer"
                className="transition hover:text-red-600"
              >
                GitHub
              </a>
            </div>
          </div>
        </footer>
      </body>
    </html>
  );
}
