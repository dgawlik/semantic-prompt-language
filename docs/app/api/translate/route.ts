import { NextRequest, NextResponse } from "next/server";
import { serverCompileSpl } from "@/lib/spl-server";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as { source?: string };
    if (typeof body.source !== "string") {
      return NextResponse.json(
        { error: "SPL v6 compiles .spl source directly; use /api/compile or the skills/spl-lang/SKILL.md Agent Skill." },
        { status: 400 }
      );
    }
    const result = serverCompileSpl(body.source);
    return NextResponse.json(result, { status: result.ok ? 200 : 422 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
