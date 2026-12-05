import { readFile } from "node:fs/promises";

/**
 * Text from a PDF, page by page, in reading order. A scanned PDF with no text
 * layer gives an empty string (no OCR). Never runs scripts inside the PDF.
 */
export async function extractPdfText(data: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(data),
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const pages: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        text += item.str + (item.hasEOL ? "\n" : " ");
      }
      pages.push(text.replace(/[ \t]+\n/g, "\n").replace(/ {2,}/g, " ").trim());
    }
    return pages.filter(Boolean).join("\n\n");
  } finally {
    await task.destroy();
  }
}

export async function readPdfFile(path: string): Promise<string> {
  return extractPdfText(await readFile(path));
}
