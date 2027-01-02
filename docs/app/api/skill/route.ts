import * as fs from "node:fs";
import * as path from "node:path";

export const dynamic = "force-static";

function readSkillFile(): string {
  const candidates = [
    path.resolve(process.cwd(), "..", "skills", "spl-lang", "SKILL.md"),
    path.resolve(process.cwd(), "skills", "spl-lang", "SKILL.md"),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf8");
    }
  }
  throw new Error("Unable to locate skills/spl-lang/SKILL.md");
}

export async function GET() {
  const content = readSkillFile();
  return new Response(content, {
    status: 200,
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": 'attachment; filename="SKILL.md"',
      "Cache-Control": "public, max-age=3600",
    },
  });
}
