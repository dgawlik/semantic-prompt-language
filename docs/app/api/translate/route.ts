import { NextRequest, NextResponse } from "next/server";
import { serverTranslateProse } from "@/lib/spl-server";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      prose?: string;
      model?: string;
      maxAttempts?: number;
    };

    if (!body.prose || typeof body.prose !== "string" || !body.prose.trim()) {
      return NextResponse.json({ error: "Prose instructions cannot be empty." }, { status: 400 });
    }

    const result = await serverTranslateProse({
      prose: body.prose,
      model: body.model,
      maxAttempts: body.maxAttempts,
    });

    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
