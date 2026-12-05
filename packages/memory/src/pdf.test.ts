import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractPdfText } from "./sources/pdf.js";
import { readCourseFiles } from "./sources/files.js";

/** A one-page-per-string PDF with a text layer, built by hand. pdf.js rebuilds the xref table itself. */
export function makePdf(pages: string[]): Uint8Array {
  const objs: string[] = ["<< /Type /Catalog /Pages 2 0 R >>"];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((text, i) => {
    const stream = `BT /F1 14 Tf 50 700 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

describe("pdf extractor", () => {
  it("pdf: extracts the text of every page", async () => {
    const text = await extractPdfText(makePdf(["The SEN3999 deadline is 12 January.", "Marks: 40 percent project."]));
    expect(text).toContain("SEN3999 deadline is 12 January");
    expect(text).toContain("Marks: 40 percent project");
  });

  it("pdf: a file that is not a PDF is an error, not empty text", async () => {
    await expect(extractPdfText(new TextEncoder().encode("hello"))).rejects.toThrow();
  });

  it("course files: PDFs are indexed, and a broken PDF is skipped without stopping the folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "memory-pdf-"));
    try {
      await writeFile(join(dir, "brief.pdf"), makePdf(["Mini project brief: build a booking app."]));
      await writeFile(join(dir, "broken.pdf"), "not a pdf");
      await writeFile(join(dir, "notes.md"), "Lecture notes");
      const docs = await readCourseFiles([dir]);
      expect(docs.map((d) => d.title).sort()).toEqual(["brief.pdf", "notes.md"]);
      expect(docs.find((d) => d.title === "brief.pdf")!.text).toContain("booking app");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
