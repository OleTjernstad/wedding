import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { buildExportManifest } from "@/lib/export/export-manifest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  await auth.protect();
  const manifest = await buildExportManifest();
  return NextResponse.json(manifest, {
    headers: { "Cache-Control": "no-store" },
  });
}
