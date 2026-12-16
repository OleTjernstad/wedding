"use client";

import { FileDown, FolderArchive, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useState } from "react";

type ExportType = "pdf" | "zip";

function fileNameFromHeader(header: string | null, fallback: string) {
  const match = header?.match(/filename="?([^";]+)"?/i);
  return match?.[1] ?? fallback;
}

export function ExportButtons({ className }: { className?: string }) {
  const [loading, setLoading] = useState<ExportType | null>(null);

  async function download(type: ExportType) {
    setLoading(type);
    const toastId = toast.loading(
      type === "pdf"
        ? "Lager PDF …"
        : "Pakker gaveliste, bilder og data. Dette kan ta litt tid …"
    );
    try {
      const res = await fetch(`/admin/export?type=${type}`, {
        cache: "no-store",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileNameFromHeader(
        res.headers.get("Content-Disposition"),
        type === "pdf" ? "mottatte-gaver.pdf" : "bryllup-eksport.zip"
      );
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast.success("Nedlastingen er klar", { id: toastId });
    } catch (err) {
      console.error(err);
      toast.error("Eksporten feilet. Prøv igjen.", { id: toastId });
    } finally {
      setLoading(null);
    }
  }

  return (
    <div className={cn("flex flex-wrap gap-2", className)}>
      <Button
        variant="outline"
        onClick={() => download("pdf")}
        disabled={loading !== null}
      >
        {loading === "pdf" ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <FileDown className="h-4 w-4" />
        )}
        Last ned PDF
      </Button>
      <Button onClick={() => download("zip")} disabled={loading !== null}>
        {loading === "zip" ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <FolderArchive className="h-4 w-4" />
        )}
        Eksporter alt (ZIP)
      </Button>
    </div>
  );
}
