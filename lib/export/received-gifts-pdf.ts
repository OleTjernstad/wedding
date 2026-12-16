import {
  PDFDocument,
  PDFFont,
  PDFPage,
  StandardFonts,
  rgb,
} from "pdf-lib";

import {
  DANCING_SCRIPT_700_TTF_BASE64,
  ICON_PNG_BASE64,
} from "./pdf-assets";

import type { ReceivedGift } from "@prisma/client";
import fontkit from "@pdf-lib/fontkit";

// A4 i punkter
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 50;
const MARGIN_TOP = 60;
const MARGIN_BOTTOM = 60;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;

const COL_GIVEN_BY = 190;
const COL_COMMENT = CONTENT_WIDTH - COL_GIVEN_BY;
const BULLET_INDENT = 10;
const CELL_PADDING_X = 6;
const CELL_PADDING_Y = 6;

const FONT_SIZE = 10;
const LINE_HEIGHT = 13;

// Farger fra nettsiden (Tailwind purple/gray + decorative-curves.svg)
const hex = (h: string) =>
  rgb(
    parseInt(h.slice(1, 3), 16) / 255,
    parseInt(h.slice(3, 5), 16) / 255,
    parseInt(h.slice(5, 7), 16) / 255
  );
const PURPLE_800 = hex("#6b21a8");
const PURPLE_600 = hex("#9333ea");
const PURPLE_100 = hex("#f3e8ff");
const PURPLE_50 = hex("#faf5ff");
const CURVE_PURPLE = hex("#a78bfa");
const CURVE_PINK = hex("#f472b6");
const GRAY_800 = hex("#1f2937");
const GRAY_700 = hex("#374151");
const GRAY_500 = hex("#6b7280");

const COLOR_TEXT = GRAY_700;
const COLOR_MUTED = GRAY_500;
const COLOR_ACCENT = CURVE_PURPLE;
const COLOR_HEADER_BG = PURPLE_50;
const COLOR_ZEBRA = hex("#fdfbff");
const COLOR_RULE = PURPLE_100;

// Kurvene fra public/decorative-curves.svg (viewBox 800x180)
const CURVE_PATHS: Array<[string, ReturnType<typeof rgb>]> = [
  ["M 0 120 C 100 60, 200 180, 400 100 S 700 40, 800 120", CURVE_PURPLE],
  ["M 0 120 C 120 160, 300 20, 500 140 S 700 180, 800 80", CURVE_PINK],
];

export interface GiverGroup {
  name: string;
  count: number;
  comments: string[];
}

/**
 * Nøkkel for å slå sammen like navn: ignorerer store/små bokstaver,
 * tegnsetting, ekstra mellomrom, "&"/"+"/"," vs "og" og rekkefølgen på
 * ordene ("Ola og Kari Nordmann" == "Kari & Ola Nordmann").
 */
export function giverKey(name: string) {
  const words = name
    .normalize("NFC")
    .toLocaleLowerCase("nb-NO")
    .replace(/[&+,.()"'´`!?_-]/g, " ")
    .split(/\s+/)
    .filter((w) => w && w !== "og" && w !== "and");
  // Ordene sorteres, så "Kari & Ola Nordmann" == "Ola og Kari Nordmann"
  const key = Array.from(new Set(words)).sort().join(" ");
  return key || name.trim().toLocaleLowerCase("nb-NO");
}

/** Samler mottatte gaver per giver, med alle kommentarene under ett navn. */
export function groupByGiver(gifts: ReceivedGift[]): GiverGroup[] {
  const groups = new Map<
    string,
    { variants: Map<string, number>; count: number; comments: string[] }
  >();
  for (const gift of [...gifts].sort((a, b) => a.number - b.number)) {
    const display = gift.givenBy.replace(/\s+/g, " ").trim();
    if (!display) continue;
    const key = giverKey(display);
    let group = groups.get(key);
    if (!group) {
      group = { variants: new Map(), count: 0, comments: [] };
      groups.set(key, group);
    }
    group.variants.set(display, (group.variants.get(display) ?? 0) + 1);
    group.count++;
    const comment = gift.comment?.trim();
    if (comment && !group.comments.includes(comment)) group.comments.push(comment);
  }
  return Array.from(groups.values())
    .map((g) => ({
      // Mest brukte skrivemåte (første ved likhet)
      name: [...g.variants.entries()].reduce((best, cur) =>
        cur[1] > best[1] ? cur : best
      )[0],
      count: g.count,
      comments: g.comments,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "nb-NO"));
}

export interface ReceivedGiftsPdfOptions {
  /** Brudeparet, skrevet med Dancing Script øverst */
  couple?: string;
  /** Bryllupsdato, vises under tittelen */
  weddingDate?: string;
  title?: string;
  subtitle?: string;
  generatedAt?: Date;
}

/**
 * Standardfontene i PDF (WinAnsi) støtter æøå, men ikke emoji o.l.
 * Tegn fonten ikke kan tegne fjernes, så genereringen ikke feiler.
 */
function makeSanitizer(fonts: PDFFont[]) {
  const supported = fonts.map((f) => new Set(f.getCharacterSet()));
  return (text: string) =>
    Array.from(text.normalize("NFC").replace(/\r\n?/g, "\n").replace(/\t/g, " "))
      .filter(
        (ch) => ch === "\n" || supported.every((set) => set.has(ch.codePointAt(0)!))
      )
      .join("");
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number) {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push("");
      continue;
    }
    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
        continue;
      }
      if (current) lines.push(current);
      // Ord som er lengre enn kolonnen deles opp
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > maxWidth) {
        let cut = rest.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut--;
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      current = rest;
    }
    lines.push(current);
  }
  // Fjern tomme linjer på slutten
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export async function buildReceivedGiftsPdf(
  gifts: ReceivedGift[],
  options: ReceivedGiftsPdfOptions = {}
): Promise<Uint8Array> {
  const generatedAt = options.generatedAt ?? new Date();
  const title = options.title ?? "Mottatte gaver";

  const couple = options.couple ?? "Miriam & Ole Tosten";
  const weddingDate = options.weddingDate ?? "21. juni 2025";

  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(`${title} – ${couple}`);
  pdf.setCreator("Gaveliste");
  pdf.setCreationDate(generatedAt);

  const serif = await pdf.embedFont(StandardFonts.TimesRoman);
  const serifItalic = await pdf.embedFont(StandardFonts.TimesRomanItalic);
  const sans = await pdf.embedFont(StandardFonts.Helvetica);
  const sansBold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const script = await pdf.embedFont(
    Buffer.from(DANCING_SCRIPT_700_TTF_BASE64, "base64")
  );
  const icon = await pdf.embedPng(Buffer.from(ICON_PNG_BASE64, "base64"));
  const sanitize = makeSanitizer([serif, serifItalic, sans, sansBold]);
  const sanitizeScript = makeSanitizer([script]);

  const groups = groupByGiver(gifts);
  const dateText = new Intl.DateTimeFormat("nb-NO", {
    dateStyle: "long",
    timeZone: "Europe/Oslo",
  }).format(generatedAt);

  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;

  const drawTableHeader = () => {
    const h = LINE_HEIGHT + CELL_PADDING_Y * 2;
    page.drawRectangle({
      x: MARGIN_X,
      y: y - h,
      width: CONTENT_WIDTH,
      height: h,
      color: COLOR_HEADER_BG,
    });
    const textY = y - CELL_PADDING_Y - FONT_SIZE + 1;
    const headers: Array<[string, number]> = [
      ["Fra", MARGIN_X],
      ["Gave / kommentar", MARGIN_X + COL_GIVEN_BY],
    ];
    for (const [label, x] of headers) {
      page.drawText(label, {
        x: x + CELL_PADDING_X,
        y: textY,
        size: 9,
        font: sansBold,
        color: PURPLE_800,
      });
    }
    y -= h;
  };

  const newPage = (first: boolean) => {
    page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    pages.push(page);
    y = PAGE_HEIGHT - MARGIN_TOP;

    const drawCurves = (centerX: number, topY: number, width: number) => {
      const scale = width / 800;
      for (const [path, color] of CURVE_PATHS) {
        page.drawSvgPath(path, {
          x: centerX - width / 2,
          y: topY,
          scale,
          borderColor: color,
          borderWidth: 4,
          borderOpacity: 0.9,
        });
      }
      return 180 * scale;
    };

    if (first) {
      // Myk lilla toning øverst, som hero-seksjonen på nettsiden
      // (heldekkende interpolerte farger; gjennomsiktige felt gir striper)
      const fadeHeight = 300;
      const steps = 75;
      const from = [0xf3 / 255, 0xe8 / 255, 0xff / 255]; // purple-100
      for (let i = 0; i < steps; i++) {
        const t = i / (steps - 1);
        const [r, g, b] = from.map((c) => c + (1 - c) * t);
        page.drawRectangle({
          x: 0,
          y: PAGE_HEIGHT - (fadeHeight / steps) * (i + 1),
          width: PAGE_WIDTH,
          height: fadeHeight / steps + 1,
          color: rgb(r, g, b),
        });
      }

      const iconSize = 72;
      page.drawImage(icon, {
        x: (PAGE_WIDTH - iconSize) / 2,
        y: y - iconSize,
        width: iconSize,
        height: iconSize,
      });
      y -= iconSize + 14;

      const coupleText = sanitizeScript(couple);
      const coupleSize = 34;
      page.drawText(coupleText, {
        x: (PAGE_WIDTH - script.widthOfTextAtSize(coupleText, coupleSize)) / 2,
        y: y - coupleSize,
        size: coupleSize,
        font: script,
        color: PURPLE_800,
      });
      y -= coupleSize + 14;

      const titleText = sanitize(title);
      const titleSize = 16;
      page.drawText(titleText, {
        x: (PAGE_WIDTH - sans.widthOfTextAtSize(titleText, titleSize)) / 2,
        y: y - titleSize,
        size: titleSize,
        font: sans,
        color: PURPLE_600,
      });
      y -= titleSize + 10;

      const sub = sanitize(
        options.subtitle ??
          `${weddingDate} · ${gifts.length} ${gifts.length === 1 ? "gave" : "gaver"} fra ${groups.length} ${groups.length === 1 ? "giver" : "givere"}`
      );
      const subSize = 10.5;
      page.drawText(sub, {
        x: (PAGE_WIDTH - sans.widthOfTextAtSize(sub, subSize)) / 2,
        y: y - subSize,
        size: subSize,
        font: sans,
        color: GRAY_500,
      });
      y -= subSize + 6;

      y -= drawCurves(PAGE_WIDTH / 2, y, 300) + 10;
    } else {
      const iconSize = 26;
      page.drawImage(icon, {
        x: MARGIN_X,
        y: y - iconSize + 4,
        width: iconSize,
        height: iconSize,
      });
      const label = sanitizeScript(couple);
      page.drawText(label, {
        x: MARGIN_X + iconSize + 8,
        y: y - 16,
        size: 18,
        font: script,
        color: PURPLE_800,
      });
      const right = sanitize(title);
      page.drawText(right, {
        x: PAGE_WIDTH - MARGIN_X - sans.widthOfTextAtSize(right, 10),
        y: y - 14,
        size: 10,
        font: sans,
        color: PURPLE_600,
      });
      y -= iconSize + 12;
    }

    drawTableHeader();
  };

  newPage(true);

  if (groups.length === 0) {
    page.drawText("Ingen gaver er registrert ennå.", {
      x: MARGIN_X + CELL_PADDING_X,
      y: y - 24,
      size: 11,
      font: serifItalic,
      color: COLOR_MUTED,
    });
  }

  groups.forEach((group, index) => {
    const nameWidth = COL_GIVEN_BY - CELL_PADDING_X * 2;
    const nameLines = wrapText(sanitize(group.name), sansBold, FONT_SIZE, nameWidth);
    const countLabel =
      group.count > 1 ? `${group.count} gaver` : null;

    const commentWidth = COL_COMMENT - CELL_PADDING_X * 2 - BULLET_INDENT;
    const bullet = group.comments.length > 1;
    const commentBlocks = group.comments.map((c) =>
      wrapText(sanitize(c), sans, FONT_SIZE, bullet ? commentWidth : commentWidth + BULLET_INDENT)
    );
    const commentLineCount = commentBlocks.reduce((n, b) => n + b.length, 0);
    const leftLineCount = nameLines.length + (countLabel ? 1 : 0);
    const lineCount = Math.max(1, leftLineCount, commentLineCount);
    const rowHeight = lineCount * LINE_HEIGHT + CELL_PADDING_Y * 2;

    if (y - rowHeight < MARGIN_BOTTOM) newPage(false);

    if (index % 2 === 1) {
      page.drawRectangle({
        x: MARGIN_X,
        y: y - rowHeight,
        width: CONTENT_WIDTH,
        height: rowHeight,
        color: COLOR_ZEBRA,
      });
    }

    const firstLineY = y - CELL_PADDING_Y - FONT_SIZE + 1;
    nameLines.forEach((line, i) =>
      page.drawText(line, {
        x: MARGIN_X + CELL_PADDING_X,
        y: firstLineY - i * LINE_HEIGHT,
        size: FONT_SIZE,
        font: sansBold,
        color: GRAY_800,
      })
    );
    if (countLabel) {
      page.drawText(countLabel, {
        x: MARGIN_X + CELL_PADDING_X,
        y: firstLineY - nameLines.length * LINE_HEIGHT,
        size: 8.5,
        font: serifItalic,
        color: PURPLE_600,
      });
    }

    const commentX = MARGIN_X + COL_GIVEN_BY + CELL_PADDING_X;
    let line = 0;
    for (const block of commentBlocks) {
      if (bullet) {
        page.drawCircle({
          x: commentX + 3,
          y: firstLineY - line * LINE_HEIGHT + 3,
          size: 1.4,
          color: COLOR_ACCENT,
        });
      }
      for (const text of block) {
        page.drawText(text, {
          x: commentX + (bullet ? BULLET_INDENT : 0),
          y: firstLineY - line * LINE_HEIGHT,
          size: FONT_SIZE,
          font: sans,
          color: COLOR_TEXT,
        });
        line++;
      }
    }

    y -= rowHeight;
    page.drawLine({
      start: { x: MARGIN_X, y },
      end: { x: MARGIN_X + CONTENT_WIDTH, y },
      thickness: 0.4,
      color: COLOR_RULE,
    });
  });

  // Bunntekst med sidetall
  pages.forEach((p, i) => {
    const footer = `Side ${i + 1} av ${pages.length}`;
    const w = sans.widthOfTextAtSize(footer, 8);
    p.drawText(footer, {
      x: PAGE_WIDTH - MARGIN_X - w,
      y: MARGIN_BOTTOM / 2,
      size: 8,
      font: sans,
      color: COLOR_MUTED,
    });
    p.drawText(sanitize(`Generert ${dateText}`), {
      x: MARGIN_X,
      y: MARGIN_BOTTOM / 2,
      size: 8,
      font: sans,
      color: COLOR_MUTED,
    });
  });

  return pdf.save();
}
