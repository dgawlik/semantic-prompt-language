import { NextRequest, NextResponse } from "next/server";
import { serverRunSpl } from "@/lib/spl-server";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      source?: string;
      inputs?: Record<string, unknown>;
      initialState?: Record<string, unknown>;
    };
    if (!body.source || typeof body.source !== "string") {
      return NextResponse.json({ error: "Missing SPL source code." }, { status: 400 });
    }
    const result = await serverRunSpl({
      source: body.source,
      inputs: body.inputs,
      initialState: body.initialState,
    });
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
