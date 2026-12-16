import type { ExportImage, ExportManifest } from "./export-manifest";

import { downloadZip } from "client-zip";

/** Hvor mange bilder som hentes samtidig */
const IMAGE_CONCURRENCY = 3;
/** Maks størrelse per del når ZIP-en må bygges i minnet */
const PART_BUDGET_BYTES = 500 * 1024 * 1024;

export interface ExportProgress {
  phase: "manifest" | "images" | "saving" | "done";
  done: number;
  total: number;
  part?: number;
  parts?: number;
  missing: number;
}

type ZipEntry = { name: string; input: Response | string; lastModified?: Date };

type SaveFilePicker = (options: {
  suggestedName?: string;
  types?: Array<{ description: string; accept: Record<string, string[]> }>;
}) => Promise<{ createWritable(): Promise<WritableStream> }>;

function getSaveFilePicker(): SaveFilePicker | null {
  const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker })
    .showSaveFilePicker;
  return typeof picker === "function" ? picker.bind(window) : null;
}

export function canStreamToDisk() {
  return typeof window !== "undefined" && getSaveFilePicker() !== null;
}

/**
 * Henter ett bilde: først direkte fra S3 via presignert URL, ellers via
 * serverens strømmende reserve-rute. Returnerer null om begge feiler.
 */
function createImageFetcher(signal: AbortSignal) {
  // Slutter å prøve direkte henting ved CORS-feil, eller etter noen feil på
  // rad (f.eks. 403), så vi ikke dobler antall kall for hvert bilde
  const MAX_DIRECT_FAILURES = 3;
  let directWorks = true;
  let directFailures = 0;
  const directFailed = () => {
    if (++directFailures >= MAX_DIRECT_FAILURES) directWorks = false;
  };

  return async function fetchImage(img: ExportImage): Promise<Response | null> {
    if (img.url && directWorks) {
      try {
        const res = await fetch(img.url, {
          signal,
          mode: "cors",
          credentials: "omit",
        });
        if (res.ok && res.body) {
          directFailures = 0;
          return res;
        }
        res.body?.cancel().catch(() => {});
        directFailed();
      } catch (err) {
        if (signal.aborted) throw err;
        // TypeError = typisk CORS/nettverk: bruk serveren for resten
        directWorks = false;
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(img.proxyUrl, { signal });
        if (res.ok && res.body) return res;
        res.body?.cancel().catch(() => {});
        if (res.status === 404) break; // Finnes ikke: ingen vits å prøve igjen
      } catch (err) {
        if (signal.aborted) throw err;
      }
    }
    return null;
  };
}

async function* imageEntries(
  images: ExportImage[],
  fetchImage: (img: ExportImage) => Promise<Response | null>,
  missing: string[],
  onImageDone: () => void
): AsyncGenerator<ZipEntry> {
  // Holder noen få forespørsler i gang samtidig, men gir dem i rekkefølge.
  // client-zip leser én fil ferdig før den ber om neste, så minnebruken holdes lav.
  const pending: Array<Promise<Response | null>> = [];
  let next = 0;
  const fill = () => {
    while (next < images.length && pending.length < IMAGE_CONCURRENCY) {
      pending.push(fetchImage(images[next++]));
    }
  };
  fill();
  for (const img of images) {
    const res = await pending.shift()!;
    fill();
    if (res) {
      yield { name: img.zipPath, input: res, lastModified: new Date(img.lastModified) };
    } else {
      missing.push(img.zipPath);
    }
    onImageDone();
  }
}

async function* entriesForPart(opts: {
  includeBase: boolean;
  manifest: ExportManifest;
  pdf: Response | null;
  images: ExportImage[];
  fetchImage: (img: ExportImage) => Promise<Response | null>;
  onImageDone: () => void;
}): AsyncGenerator<ZipEntry> {
  const exportedAt = new Date(opts.manifest.exportedAt);
  if (opts.includeBase) {
    if (opts.pdf) {
      yield { name: "mottatte-gaver.pdf", input: opts.pdf, lastModified: exportedAt };
    }
    for (const file of opts.manifest.textFiles) {
      yield { name: file.path, input: file.content, lastModified: exportedAt };
    }
  }
  const missing: string[] = [];
  yield* imageEntries(opts.images, opts.fetchImage, missing, opts.onImageDone);
  if (missing.length) {
    yield {
      name: "mangler.txt",
      input:
        "Disse bildene kunne ikke hentes under eksporten:\r\n\r\n" +
        missing.join("\r\n"),
      lastModified: exportedAt,
    };
  }
}

function splitIntoParts(images: ExportImage[]) {
  const parts: ExportImage[][] = [[]];
  let size = 0;
  for (const img of images) {
    const current = parts[parts.length - 1];
    if (current.length > 0 && size + img.size > PART_BUDGET_BYTES) {
      parts.push([]);
      size = 0;
    }
    parts[parts.length - 1].push(img);
    size += img.size;
  }
  return parts;
}

function triggerDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Full eksport bygget i nettleseren.
 * - Chrome/Edge: brukeren velger fil, og ZIP-en strømmes rett til disk.
 * - Andre: ZIP-en deles i deler på ~500 MB som lastes ned etter hverandre.
 *
 * Må kalles direkte fra et klikk (filvelgeren krever en brukerhandling).
 */
export async function runFullExport(opts: {
  signal: AbortSignal;
  onProgress: (p: ExportProgress) => void;
}): Promise<{ cancelled: boolean; missing: number; parts: number }> {
  const { signal, onProgress } = opts;

  // Filvelgeren må åpnes før noe annet ventes på, ellers utløper klikket
  const picker = getSaveFilePicker();
  let writablePromise: Promise<WritableStream> | null = null;
  if (picker) {
    try {
      const handle = await picker({
        suggestedName: "bryllup-eksport.zip",
        types: [{ description: "ZIP-arkiv", accept: { "application/zip": [".zip"] } }],
      });
      writablePromise = handle.createWritable();
    } catch (err) {
      if ((err as DOMException)?.name === "AbortError") {
        return { cancelled: true, missing: 0, parts: 0 };
      }
      writablePromise = null; // Faller tilbake til nedlasting i deler
    }
  }

  onProgress({ phase: "manifest", done: 0, total: 0, missing: 0 });
  let manifest: ExportManifest;
  let pdf: Response | null;
  try {
    const [manifestRes, pdfRes] = await Promise.all([
      fetch("/admin/export/manifest", { signal, cache: "no-store" }),
      fetch("/admin/export?type=pdf", { signal, cache: "no-store" }),
    ]);
    if (!manifestRes.ok) throw new Error(`Manifest: HTTP ${manifestRes.status}`);
    manifest = await manifestRes.json();
    pdf = pdfRes.ok ? pdfRes : null;
  } catch (err) {
    // Forkast den halvåpne filen fra filvelgeren
    writablePromise?.then((w) => w.abort()).catch(() => {});
    if (signal.aborted) return { cancelled: true, missing: 0, parts: 0 };
    throw err;
  }

  const total = manifest.images.length;
  let done = 0;
  let missingCount = 0;
  const fetchImage = createImageFetcher(signal);
  const countingFetch = async (img: ExportImage) => {
    const res = await fetchImage(img);
    if (!res) missingCount++;
    return res;
  };

  if (writablePromise) {
    const writable = await writablePromise;
    const report = () =>
      onProgress({ phase: "images", done, total, missing: missingCount });
    report();
    const zip = downloadZip(
      entriesForPart({
        includeBase: true,
        manifest,
        pdf,
        images: manifest.images,
        fetchImage: countingFetch,
        onImageDone: () => {
          done++;
          report();
        },
      }),
      { compress: ["text/*", "application/json"] }
    );
    try {
      await zip.body!.pipeTo(writable, { signal });
    } catch (err) {
      if (signal.aborted) return { cancelled: true, missing: missingCount, parts: 1 };
      throw err;
    }
    onProgress({ phase: "done", done, total, missing: missingCount });
    return { cancelled: false, missing: missingCount, parts: 1 };
  }

  const parts = splitIntoParts(manifest.images);
  for (let i = 0; i < parts.length; i++) {
    const report = (phase: ExportProgress["phase"]) =>
      onProgress({
        phase,
        done,
        total,
        part: i + 1,
        parts: parts.length,
        missing: missingCount,
      });
    report("images");
    const zip = downloadZip(
      entriesForPart({
        includeBase: i === 0,
        manifest,
        pdf,
        images: parts[i],
        fetchImage: countingFetch,
        onImageDone: () => {
          done++;
          report("images");
        },
      }),
      { compress: ["text/*", "application/json"] }
    );
    let blob: Blob;
    try {
      blob = await zip.blob();
    } catch (err) {
      if (signal.aborted) return { cancelled: true, missing: missingCount, parts: i };
      throw err;
    }
    if (signal.aborted) return { cancelled: true, missing: missingCount, parts: i };
    report("saving");
    const suffix = parts.length > 1 ? `-del-${i + 1}-av-${parts.length}` : "";
    triggerDownload(blob, `${manifest.archiveName}${suffix}.zip`);
  }
  onProgress({ phase: "done", done, total, missing: missingCount });
  return { cancelled: false, missing: missingCount, parts: parts.length };
}
