import { NextResponse } from "next/server";
import JSZip from "jszip";
import { auth } from "@clerk/nextjs/server";
import {
  buildReceivedGiftsPdf,
  groupByGiver,
} from "@/lib/export/received-gifts-pdf";
import { db } from "@/lib/db";
import { getFileFromBucket } from "@/lib/s3/manage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Henting av mange bilder kan ta litt tid
export const maxDuration = 300;

const IMAGE_CONCURRENCY = 5;

function csvCell(value: unknown) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[";\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Semikolon + BOM gjør at norsk Excel åpner filen riktig
function toCsv(header: string[], rows: unknown[][]) {
  return (
    "﻿" +
    [header, ...rows].map((row) => row.map(csvCell).join(";")).join("\r\n")
  );
}

function safeName(name: string) {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "fil";
}

function uniqueName(name: string, used: Set<string>) {
  let candidate = name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; used.has(candidate.toLowerCase()); i++) {
    candidate = `${base} (${i})${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

async function readObject(img: {
  bucket: string;
  fileName: string;
  path: string;
}) {
  const stream = await getFileFromBucket({
    bucketName: img.bucket,
    fileName: img.fileName,
    path: img.path,
  });
  if (!stream) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
) {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    })
  );
  return results;
}

function stamp(date: Date) {
  // yyyy-mm-dd i norsk tid
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(
    date
  );
}

export async function GET(req: Request) {
  await auth.protect();

  const type = new URL(req.url).searchParams.get("type") ?? "zip";
  const now = new Date();
  const receivedGifts = await db.receivedGift.findMany({
    orderBy: { number: "asc" },
  });
  const pdfBytes = await buildReceivedGiftsPdf(receivedGifts, {
    generatedAt: now,
  });

  if (type === "pdf") {
    return new NextResponse(Buffer.from(pdfBytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="mottatte-gaver-${stamp(now)}.pdf"`,
        "Cache-Control": "no-store",
      },
    });
  }

  if (type !== "zip") {
    return NextResponse.json({ error: "Ukjent type" }, { status: 400 });
  }

  const [gifts, images] = await Promise.all([
    db.gift.findMany({
      include: { category: true, reservations: true },
      orderBy: [{ category: { name: "asc" } }, { name: "asc" }],
    }),
    db.uploadedImage.findMany({ orderBy: { createdAt: "asc" } }),
  ]);

  const zip = new JSZip();

  zip.file("mottatte-gaver.pdf", pdfBytes);
  zip.file(
    "mottatte-gaver.csv",
    toCsv(
      ["Nr", "Gitt av", "Kommentar"],
      receivedGifts.map((g) => [g.number, g.givenBy, g.comment])
    )
  );
  zip.file(
    "gaver-per-giver.csv",
    toCsv(
      ["Fra", "Antall gaver", "Kommentarer"],
      groupByGiver(receivedGifts).map((g) => [
        g.name,
        g.count,
        g.comments.join(" | "),
      ])
    )
  );
  zip.file(
    "gaveliste-reservasjoner.csv",
    toCsv(
      [
        "Kategori",
        "Gave",
        "Butikk",
        "Lenke",
        "Antall",
        "Reservert",
        "Reservasjonsmeldinger",
      ],
      gifts.map((g) => [
        g.category.name,
        g.name,
        g.store,
        g.link,
        g.quantity,
        g.reservedQuantity,
        g.reservations
          .map((r) => r.message?.trim())
          .filter(Boolean)
          .join(" | "),
      ])
    )
  );

  // Bilder grupperes i mapper per opplasting (batch)
  const batchFolders = new Map<string, string>();
  const usedFolderNames = new Set<string>();
  const usedFileNames = new Map<string, Set<string>>();
  const messages: string[] = [];

  const imageEntries = images.map((img) => {
    const batchKey = img.batchId ?? `enkelt-${img.id}`;
    let folder = batchFolders.get(batchKey);
    if (!folder) {
      folder = uniqueName(
        `${stamp(img.createdAt)} ${img.batchId ? img.batchId.slice(0, 8) : "enkeltbilde"}`,
        usedFolderNames
      );
      batchFolders.set(batchKey, folder);
      usedFileNames.set(folder, new Set());
      if (img.message?.trim()) {
        messages.push(`[${folder}]\n${img.message.trim()}\n`);
      }
    }
    const fileName = uniqueName(
      safeName(img.originalName || img.fileName),
      usedFileNames.get(folder)!
    );
    return { img, zipPath: `bilder/${folder}/${fileName}` };
  });

  const missing: string[] = [];
  await mapWithConcurrency(imageEntries, IMAGE_CONCURRENCY, async (entry) => {
    try {
      const buffer = await readObject(entry.img);
      if (buffer) {
        zip.file(entry.zipPath, buffer, { date: entry.img.createdAt });
        return;
      }
    } catch (err) {
      console.error("Kunne ikke hente bilde", entry.img.fileName, err);
    }
    missing.push(entry.zipPath);
  });

  if (messages.length) {
    zip.file("bilder/meldinger.txt", messages.join("\n"));
  }

  zip.file(
    "data.json",
    JSON.stringify(
      {
        exportedAt: now.toISOString(),
        receivedGifts,
        gifts,
        uploadedImages: imageEntries.map(({ img, zipPath }) => ({
          ...img,
          zipPath: missing.includes(zipPath) ? null : zipPath,
        })),
      },
      null,
      2
    )
  );

  zip.file(
    "LESMEG.txt",
    [
      `Eksport fra gavelisten – ${stamp(now)}`,
      "",
      "mottatte-gaver.pdf           Pen oversikt over mottatte gaver, samlet per giver",
      "gaver-per-giver.csv          Samme sammenslåtte liste, for Excel",
      "mottatte-gaver.csv           Rådata slik de ble registrert (med gavenummer)",
      "gaveliste-reservasjoner.csv  Ønskelisten med reservasjoner",
      "bilder/                      Bilder delt av gjester, én mappe per opplasting",
      "bilder/meldinger.txt         Meldinger gjestene skrev sammen med bildene",
      "data.json                    Alle rådata",
      "",
      `Mottatte gaver: ${receivedGifts.length}`,
      `Bilder: ${images.length - missing.length} av ${images.length}`,
      ...(missing.length
        ? ["", "Disse bildene kunne ikke hentes:", ...missing]
        : []),
    ].join("\r\n")
  );

  const zipBuffer = await zip.generateAsync({
    type: "nodebuffer",
    // Bilder er allerede komprimert, så vi pakker uten ekstra komprimering
    compression: "STORE",
  });

  return new NextResponse(zipBuffer, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="bryllup-eksport-${stamp(now)}.zip"`,
      "Cache-Control": "no-store",
    },
  });
}
