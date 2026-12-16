import "server-only";

import { createPresignedUrlToDownload } from "@/lib/s3/manage";
import { db } from "@/lib/db";
import { groupByGiver } from "./received-gifts-pdf";

/** Hvor lenge nedlastingslenkene til bildene er gyldige */
const PRESIGN_EXPIRY_SECONDS = 6 * 60 * 60;

export interface ExportTextFile {
  path: string;
  content: string;
}

export interface ExportImage {
  id: string;
  zipPath: string;
  size: number;
  lastModified: string;
  /** Presignert URL direkte mot S3 (null om den ikke kunne lages) */
  url: string | null;
  /** Reserve: strømmes gjennom serveren, ett bilde per kall */
  proxyUrl: string;
}

export interface ExportManifest {
  exportedAt: string;
  archiveName: string;
  pdfUrl: string;
  textFiles: ExportTextFile[];
  images: ExportImage[];
}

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

export function stamp(date: Date) {
  // yyyy-mm-dd i norsk tid
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(
    date
  );
}

/**
 * Lager innholdslisten for full eksport. Bildene hentes ikke her:
 * nettleseren laster dem ned selv og bygger ZIP-en, så serveren
 * slipper lange kall og store minnetopper.
 */
export async function buildExportManifest(
  now = new Date()
): Promise<ExportManifest> {
  const [receivedGifts, gifts, images] = await Promise.all([
    db.receivedGift.findMany({ orderBy: { number: "asc" } }),
    db.gift.findMany({
      include: { category: true, reservations: true },
      orderBy: [{ category: { name: "asc" } }, { name: "asc" }],
    }),
    db.uploadedImage.findMany({ orderBy: { createdAt: "asc" } }),
  ]);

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

  // Signering skjer lokalt (ingen nettverkskall), så dette går raskt
  const exportImages: ExportImage[] = await Promise.all(
    imageEntries.map(async ({ img, zipPath }) => {
      let url: string | null = null;
      try {
        url = await createPresignedUrlToDownload({
          bucketName: img.bucket,
          fileName: img.fileName,
          path: img.path,
          expiry: PRESIGN_EXPIRY_SECONDS,
        });
      } catch (err) {
        console.error("Kunne ikke presignere", img.fileName, err);
      }
      return {
        id: img.id,
        zipPath,
        size: img.fileSize,
        lastModified: img.createdAt.toISOString(),
        url,
        proxyUrl: `/admin/export/image/${encodeURIComponent(img.id)}`,
      };
    })
  );

  const textFiles: ExportTextFile[] = [
    {
      path: "gaver-per-giver.csv",
      content: toCsv(
        ["Fra", "Antall gaver", "Kommentarer"],
        groupByGiver(receivedGifts).map((g) => [
          g.name,
          g.count,
          g.comments.join(" | "),
        ])
      ),
    },
    {
      path: "mottatte-gaver.csv",
      content: toCsv(
        ["Nr", "Gitt av", "Kommentar"],
        receivedGifts.map((g) => [g.number, g.givenBy, g.comment])
      ),
    },
    {
      path: "gaveliste-reservasjoner.csv",
      content: toCsv(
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
      ),
    },
    {
      path: "data.json",
      content: JSON.stringify(
        {
          exportedAt: now.toISOString(),
          receivedGifts,
          gifts,
          uploadedImages: imageEntries.map(({ img, zipPath }) => ({
            ...img,
            zipPath,
          })),
        },
        null,
        2
      ),
    },
    {
      path: "LESMEG.txt",
      content: [
        `Eksport fra gavelisten – ${stamp(now)}`,
        "",
        "mottatte-gaver.pdf           Pen oversikt over mottatte gaver, samlet per giver",
        "gaver-per-giver.csv          Samme sammenslåtte liste, for Excel",
        "mottatte-gaver.csv           Rådata slik de ble registrert (med gavenummer)",
        "gaveliste-reservasjoner.csv  Ønskelisten med reservasjoner",
        "bilder/                      Bilder delt av gjester, én mappe per opplasting",
        "bilder/meldinger.txt         Meldinger gjestene skrev sammen med bildene",
        "data.json                    Alle rådata",
        "mangler.txt                  Finnes bare hvis noen bilder ikke kunne hentes",
        "",
        `Mottatte gaver: ${receivedGifts.length}`,
        `Bilder: ${images.length}`,
      ].join("\r\n"),
    },
  ];
  if (messages.length) {
    textFiles.push({ path: "bilder/meldinger.txt", content: messages.join("\n") });
  }

  return {
    exportedAt: now.toISOString(),
    archiveName: `bryllup-eksport-${stamp(now)}`,
    pdfUrl: "/admin/export?type=pdf",
    textFiles,
    images: exportImages,
  };
}
