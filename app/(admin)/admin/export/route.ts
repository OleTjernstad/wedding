import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { buildReceivedGiftsPdf } from "@/lib/export/received-gifts-pdf";
import { db } from "@/lib/db";
import { stamp } from "@/lib/export/export-manifest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * PDF over mottatte gaver. Full eksport (med bilder) bygges i nettleseren
 * fra /admin/export/manifest, så denne ruten er alltid rask.
 */
export async function GET(req: Request) {
  await auth.protect();

  const type = new URL(req.url).searchParams.get("type") ?? "pdf";
  if (type !== "pdf") {
    return NextResponse.json({ error: "Ukjent type" }, { status: 400 });
  }

  const now = new Date();
  const receivedGifts = await db.receivedGift.findMany({
    orderBy: { number: "asc" },
  });
  const pdfBytes = await buildReceivedGiftsPdf(receivedGifts, {
    generatedAt: now,
  });

  return new NextResponse(Buffer.from(pdfBytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="mottatte-gaver-${stamp(now)}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
}
