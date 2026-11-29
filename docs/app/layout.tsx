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
  title: "SPL v5 — Semantic Prompt Language",
  description:
    "Deterministic, natural-language, replayable workflows for Node.js. Compile prose via OpenAI Lark CFG into canonical SPLB 5 bytecode and run on a sandboxed stack VM.",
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
                S5
              </span>
              <span className="font-semibold text-neutral-950">Semantic Prompt Language v5</span>
              <span className="text-neutral-300">/</span>
              <span className="font-mono text-neutral-500">SPLB 5 Stack VM</span>
            </div>
            <div className="flex items-center gap-6 font-mono text-neutral-600">
              <a href="/" className="transition hover:text-red-600">
                Overview
              </a>
              <a href="/vm" className="transition hover:text-red-600">
                VM
              </a>
              <a href="/playground" className="transition hover:text-red-600">
                Playground
              </a>
              <a
                href="https://github.com/dgawlik/semantic-prompt-language/blob/main/VM-SPEC.md"
                target="_blank"
                rel="noopener noreferrer"
                className="transition hover:text-red-600"
              >
                VM-SPEC.md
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
