"use client";

import { ExportProgress, runFullExport } from "@/lib/export/client-zip-export";
import { FileDown, FolderArchive, Loader2, X } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

function fileNameFromHeader(header: string | null, fallback: string) {
  const match = header?.match(/filename="?([^";]+)"?/i);
  return match?.[1] ?? fallback;
}

function progressText(p: ExportProgress) {
  if (p.phase === "manifest") return "Forbereder eksport …";
  const part = p.parts && p.parts > 1 ? ` (del ${p.part} av ${p.parts})` : "";
  if (p.phase === "saving") return `Lagrer ZIP${part} …`;
  if (p.phase === "done") return "Ferdig";
  return `Henter bilder: ${p.done} av ${p.total}${part}`;
}

export function ExportButtons({ className }: { className?: string }) {
  const [pdfLoading, setPdfLoading] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const busy = pdfLoading || progress !== null;

  async function downloadPdf() {
    setPdfLoading(true);
    const toastId = toast.loading("Lager PDF …");
    try {
      const res = await fetch("/admin/export?type=pdf", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = fileNameFromHeader(
        res.headers.get("Content-Disposition"),
        "mottatte-gaver.pdf"
      );
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast.success("PDF-en er lastet ned", { id: toastId });
    } catch (err) {
      console.error(err);
      toast.error("Kunne ikke lage PDF. Prøv igjen.", { id: toastId });
    } finally {
      setPdfLoading(false);
    }
  }

  async function exportAll() {
    const controller = new AbortController();
    abortRef.current = controller;
    // Ingen await før runFullExport: filvelgeren krever at klikket er "ferskt"
    try {
      const result = await runFullExport({
        signal: controller.signal,
        onProgress: setProgress,
      });
      if (result.cancelled) {
        if (result.parts > 0 || controller.signal.aborted) {
          toast("Eksporten ble avbrutt");
        }
        return;
      }
      const partsText =
        result.parts > 1 ? ` i ${result.parts} deler` : "";
      if (result.missing > 0) {
        toast.warning(
          `Eksporten er lagret${partsText}, men ${result.missing} bilde(r) kunne ikke hentes. Se mangler.txt i ZIP-en.`
        );
      } else {
        toast.success(`Eksporten er lagret${partsText}`);
      }
    } catch (err) {
      console.error(err);
      toast.error("Eksporten feilet. Prøv igjen.");
    } finally {
      abortRef.current = null;
      setProgress(null);
    }
  }

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={downloadPdf} disabled={busy}>
          {pdfLoading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <FileDown className="h-4 w-4" />
          )}
          Last ned PDF
        </Button>
        <Button onClick={exportAll} disabled={busy}>
          {progress ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <FolderArchive className="h-4 w-4" />
          )}
          Eksporter alt (ZIP)
        </Button>
      </div>
      {progress && (
        <div className="flex items-center gap-3 rounded-md border px-3 py-2 text-sm">
          <div className="flex-1 min-w-48 space-y-1">
            <div className="text-muted-foreground">
              {progressText(progress)}
              {progress.missing > 0 && ` · ${progress.missing} mangler`}
            </div>
            <Progress
              value={
                progress.total > 0 ? (progress.done / progress.total) * 100 : 0
              }
              className="h-1.5"
            />
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => abortRef.current?.abort()}
          >
            <X className="h-4 w-4" />
            Avbryt
          </Button>
        </div>
      )}
    </div>
  );
}
