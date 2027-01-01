import { NextRequest, NextResponse } from "next/server";
import { serverRunSpl } from "@/lib/spl-server";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      source?: string;
      fnName?: string;
      args?: unknown[];
    };
    if (!body.source || typeof body.source !== "string") {
      return NextResponse.json({ error: "Missing SPL source code." }, { status: 400 });
    }
    const result = await serverRunSpl({
      source: body.source,
      fnName: body.fnName,
      args: body.args,
    });
    return NextResponse.json(result, { status: result.ok ? 200 : 422 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
