/** Splits text into overlapping chunks, preferring paragraph and sentence breaks. */
export interface ChunkOptions {
  /** Target maximum characters per chunk. */
  size?: number;
  /** Characters repeated from the end of one chunk at the start of the next. */
  overlap?: number;
}

export const DEFAULT_CHUNK_SIZE = 1200;
export const DEFAULT_CHUNK_OVERLAP = 200;

export function chunkText(text: string, options: ChunkOptions = {}): string[] {
  const size = options.size ?? DEFAULT_CHUNK_SIZE;
  const overlap = options.overlap ?? DEFAULT_CHUNK_OVERLAP;
  if (size < 50) throw new Error("chunk size must be at least 50");
  if (overlap < 0 || overlap >= size / 2) throw new Error("overlap must be between 0 and half the chunk size");

  // NUL bytes (from UTF-16 files, say) and lone surrogates are not valid in Postgres text.
  const clean = text
    .replace(/\u0000/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd")
    .replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];

  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    if (end < clean.length) end = breakPoint(clean, start, end);
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    // Step forward, keeping `overlap` characters, and always make progress.
    start = Math.max(end - overlap, start + 1);
    // Start on a word boundary so a chunk never opens mid-word.
    const space = clean.indexOf(" ", start);
    if (space !== -1 && space - start < overlap) start = space + 1;
  }
  return chunks;
}

/** The best place to cut in the back half of the window: paragraph, then line, then sentence, then word. */
function breakPoint(text: string, start: number, end: number): number {
  const floor = start + Math.floor((end - start) / 2);
  const window = text.slice(floor, end);
  for (const sep of ["\n\n", "\n", ". ", "? ", "! ", "؟ ", " "]) {
    const at = window.lastIndexOf(sep);
    if (at !== -1) return floor + at + sep.length;
  }
  return end;
}
