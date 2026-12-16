import { NextResponse } from "next/server";
import { Readable } from "node:stream";
import { auth } from "@clerk/nextjs/server";
import { db } from "@/lib/db";
import { getFileFromBucket } from "@/lib/s3/manage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Reserve når nettleseren ikke kan hente bildet direkte fra S3 (f.eks. CORS).
 * Ett bilde per kall, og innholdet strømmes videre uten å bufres i minnet.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  await auth.protect();
  const { id } = await params;

  const img = await db.uploadedImage.findUnique({ where: { id } });
  if (!img) {
    return NextResponse.json({ error: "Fant ikke bildet" }, { status: 404 });
  }

  const stream = await getFileFromBucket({
    bucketName: img.bucket,
    fileName: img.fileName,
    path: img.path,
  });
  if (!stream) {
    return NextResponse.json({ error: "Fant ikke filen" }, { status: 404 });
  }

  return new NextResponse(Readable.toWeb(stream) as ReadableStream, {
    headers: {
      "Content-Type": img.mimeType || "application/octet-stream",
      "Cache-Control": "private, no-store",
    },
  });
}
