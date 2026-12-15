import type { BakeoffOutput, Row } from "./harness.ts";

export interface Aggregate {
  engine: string;
  /** "all" or a category. */
  group: string;
  clips: number;
  errored: number;
  empty: number;
  /** Corpus WER: total word errors over total reference words. */
  wer: number;
  termTotal: number;
  termExact: number;
  termCaseInsensitive: number;
  /** undefined when the group has no terms. */
  termAccuracy: number | undefined;
  termAccuracyCaseInsensitive: number | undefined;
  meanSeconds: number;
  /** Processing seconds over audio seconds. */
  rtf: number;
}

export function aggregate(engine: string, group: string, rows: readonly Row[]): Aggregate {
  const ok = rows.filter((r) => !r.error);
  const sum = (f: (r: Row) => number) => ok.reduce((a, r) => a + f(r), 0);
  const words = sum((r) => r.refWords);
  const termTotal = sum((r) => r.termTotal);
  const audio = sum((r) => r.audioSeconds);
  return {
    engine,
    group,
    clips: ok.length,
    errored: rows.length - ok.length,
    empty: ok.filter((r) => r.empty).length,
    wer: words === 0 ? 0 : sum((r) => r.errors) / words,
    termTotal,
    termExact: sum((r) => r.termExact),
    termCaseInsensitive: sum((r) => r.termCaseInsensitive),
    termAccuracy: termTotal === 0 ? undefined : sum((r) => r.termExact) / termTotal,
    termAccuracyCaseInsensitive: termTotal === 0 ? undefined : sum((r) => r.termCaseInsensitive) / termTotal,
    meanSeconds: ok.length === 0 ? 0 : sum((r) => r.seconds) / ok.length,
    rtf: audio === 0 ? 0 : sum((r) => r.seconds) / audio,
  };
}

/** One aggregate per engine overall and per category present, for every engine that produced rows. */
export function aggregateAll(rows: readonly Row[]): Aggregate[] {
  const engines = [...new Set(rows.map((r) => r.engine))];
  const out: Aggregate[] = [];
  for (const engine of engines) {
    const mine = rows.filter((r) => r.engine === engine);
    out.push(aggregate(engine, "all", mine));
    for (const category of [...new Set(mine.map((r) => r.category))]) out.push(aggregate(engine, category, mine.filter((r) => r.category === category)));
  }
  return out;
}

const pct = (x: number | undefined) => (x === undefined ? "n/a" : `${(x * 100).toFixed(1)}%`);

/** Markdown summary: an overall table (unavailable engines listed as such), then a WER table per category. No transcripts. */
export function markdownReport(out: BakeoffOutput, meta: { generatedAt: string; clipCount: number }): string {
  const aggs = aggregateAll(out.rows);
  const lines: string[] = [`# Dictation bake-off`, ``, `Generated ${meta.generatedAt}. ${meta.clipCount} clips recorded.`, ``];
  lines.push(`| Engine | Clips | WER | Term acc. (exact) | Term acc. (any case) | Mean s/clip | RTF | Empty | Errors |`);
  lines.push(`|---|---|---|---|---|---|---|---|---|`);
  for (const e of out.engines) {
    if (!e.availability.ok) {
      lines.push(`| ${e.id} | unavailable: ${e.availability.reason} | | | | | | | |`);
      continue;
    }
    const a = aggs.find((x) => x.engine === e.id && x.group === "all");
    if (!a) {
      lines.push(`| ${e.id} | 0 | | | | | | | |`);
      continue;
    }
    const note = e.skippedLanguage ? ` (+${e.skippedLanguage} other-language clips skipped)` : "";
    lines.push(`| ${e.id} | ${a.clips}${note} | ${pct(a.wer)} | ${pct(a.termAccuracy)} | ${pct(a.termAccuracyCaseInsensitive)} | ${a.meanSeconds.toFixed(2)} | ${a.rtf.toFixed(2)} | ${a.empty} | ${a.errored} |`);
  }
  const categories = [...new Set(out.rows.map((r) => r.category))];
  if (categories.length) {
    lines.push(``, `## WER by category (term accuracy exact in brackets)`, ``, `| Engine | ${categories.join(" | ")} |`, `|---|${categories.map(() => "---").join("|")}|`);
    for (const e of out.engines.filter((x) => x.availability.ok)) {
      const cells = categories.map((c) => {
        const a = aggs.find((x) => x.engine === e.id && x.group === c);
        return a ? `${pct(a.wer)}${a.termAccuracy === undefined ? "" : ` (${pct(a.termAccuracy)})`}` : "-";
      });
      lines.push(`| ${e.id} | ${cells.join(" | ")} |`);
    }
  }
  lines.push(``, `WER is corpus-level (total word errors / total reference words), lower is better. RTF = processing seconds / audio seconds. Seconds are each runner's own figure: see the package README.`);
  return lines.join("\n") + "\n";
}
