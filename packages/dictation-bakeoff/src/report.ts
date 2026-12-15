import type { BakeoffOutput, EngineStatus, Row } from "./harness.ts";
import type { Category, Lang } from "./script.ts";

export interface Aggregate {
  engine: string;
  /** Free label of the group: a language, a category, "all". */
  group: string;
  clips: number;
  words: number;
  errored: number;
  empty: number;
  /** Corpus WER: total word errors over total reference words, on clips the engine completed. */
  wer: number;
  /** Same, with the Arabic spelling-sensitive normalisation. */
  werStrict: number;
  /** Errored clips count as 100% wrong (all their reference words as errors); empty outputs already are. */
  werWithFailures: number;
  termTotal: number;
  termExact: number;
  termCaseInsensitive: number;
  termInListTotal: number;
  termInListAccuracy: number | undefined;
  termOutListTotal: number;
  termOutListAccuracy: number | undefined;
  /** List terms in the output that the reference does not contain, summed. */
  falseCorrections: number;
  /** undefined when the group has no terms. */
  termAccuracy: number | undefined;
  termAccuracyCaseInsensitive: number | undefined;
  /** Share of clips whose whole sentence is right after normalisation. */
  sentenceAccuracy: number | undefined;
  meanSeconds: number;
  /** Processing seconds over audio seconds. */
  rtf: number;
  speedComparable: boolean;
}

export function aggregate(engine: string, group: string, rows: readonly Row[]): Aggregate {
  const ok = rows.filter((r) => !r.error);
  const sum = (rs: readonly Row[], f: (r: Row) => number) => rs.reduce((a, r) => a + f(r), 0);
  const words = sum(ok, (r) => r.refWords);
  const termTotal = sum(ok, (r) => r.termTotal);
  const audio = sum(ok, (r) => r.audioSeconds);
  const allWords = sum(rows, (r) => r.refWords);
  return {
    engine,
    group,
    clips: ok.length,
    words,
    errored: rows.length - ok.length,
    empty: ok.filter((r) => r.empty).length,
    wer: words === 0 ? 0 : sum(ok, (r) => r.errors) / words,
    werStrict: sum(ok, (r) => r.refWordsStrict) === 0 ? 0 : sum(ok, (r) => r.errorsStrict) / sum(ok, (r) => r.refWordsStrict),
    werWithFailures: allWords === 0 ? 0 : (sum(ok, (r) => r.errors) + sum(rows.filter((r) => r.error), (r) => r.refWords)) / allWords,
    termTotal,
    termExact: sum(ok, (r) => r.termExact),
    termCaseInsensitive: sum(ok, (r) => r.termCaseInsensitive),
    termInListTotal: sum(ok, (r) => r.termInListTotal),
    termInListAccuracy: sum(ok, (r) => r.termInListTotal) === 0 ? undefined : sum(ok, (r) => r.termInListExact) / sum(ok, (r) => r.termInListTotal),
    termOutListTotal: sum(ok, (r) => r.termOutListTotal),
    termOutListAccuracy: sum(ok, (r) => r.termOutListTotal) === 0 ? undefined : sum(ok, (r) => r.termOutListExact) / sum(ok, (r) => r.termOutListTotal),
    falseCorrections: sum(ok, (r) => r.falseCorrections),
    termAccuracy: termTotal === 0 ? undefined : sum(ok, (r) => r.termExact) / termTotal,
    termAccuracyCaseInsensitive: termTotal === 0 ? undefined : sum(ok, (r) => r.termCaseInsensitive) / termTotal,
    sentenceAccuracy: ok.length === 0 ? undefined : ok.filter((r) => r.sentenceExact).length / ok.length,
    meanSeconds: ok.length === 0 ? 0 : sum(ok, (r) => r.seconds) / ok.length,
    rtf: audio === 0 ? 0 : sum(ok, (r) => r.seconds) / audio,
    speedComparable: rows.every((r) => r.speedComparable),
  };
}

/** Aggregates per engine overall and per category. */
export function aggregateAll(rows: readonly Row[]): Aggregate[] {
  const out: Aggregate[] = [];
  for (const engine of [...new Set(rows.map((r) => r.engine))]) {
    const mine = rows.filter((r) => r.engine === engine);
    out.push(aggregate(engine, "all", mine));
    for (const category of [...new Set(mine.map((r) => r.category))]) out.push(aggregate(engine, category, mine.filter((r) => r.category === category)));
  }
  return out;
}

/** Clip ids that every engine with rows completed without an error. The "all" row is over these only. */
export function commonClipIds(rows: readonly Row[]): Set<string> {
  const engines = [...new Set(rows.map((r) => r.engine))];
  const sets = engines.map((e) => new Set(rows.filter((r) => r.engine === e && !r.error).map((r) => r.clipId)));
  const [first, ...rest] = sets;
  return new Set([...(first ?? [])].filter((id) => rest.every((s) => s.has(id))));
}

export const MIN_WORDS = 100;
export const MIN_TERMS = 5;
const WARN = " ⚠";
const pct = (x: number | undefined) => (x === undefined ? "n/a" : `${(x * 100).toFixed(1)}%`);
const werCell = (a: Aggregate, v: number) => `${pct(v)}${a.words < MIN_WORDS ? WARN : ""}`;
const termCell = (a: Aggregate, v: number | undefined) => `${pct(v)}${a.termTotal > 0 && a.termTotal < MIN_TERMS ? WARN : ""}`;
const speedCell = (a: Aggregate, v: string) => (a.speedComparable ? v : "n/a (not comparable)");

const HEAD = ["Engine", "n (clips/words/terms)", "WER", "WER, failures as 100% (all clips)", "Term acc. exact", "in list", "out of list", "any case", "Sentence acc.", "False corrections", "s/clip", "RTF", "Empty", "Errors"];

function row(a: Aggregate, failureWer: number = a.werWithFailures): string {
  const inCell = `${pct(a.termInListAccuracy)}${a.termInListTotal > 0 && a.termInListTotal < MIN_TERMS ? WARN : ""}`;
  const outCell = `${pct(a.termOutListAccuracy)}${a.termOutListTotal > 0 && a.termOutListTotal < MIN_TERMS ? WARN : ""}`;
  return `| ${a.engine} | ${a.clips}/${a.words}/${a.termTotal} | ${werCell(a, a.wer)} | ${werCell(a, failureWer)} | ${termCell(a, a.termAccuracy)} | ${inCell} | ${outCell} | ${termCell(a, a.termAccuracyCaseInsensitive)} | ${pct(a.sentenceAccuracy)} | ${a.falseCorrections} | ${speedCell(a, a.meanSeconds.toFixed(2))} | ${speedCell(a, a.rtf.toFixed(2))} | ${a.empty} | ${a.errored} |`;
}

function table(lines: string[], title: string, group: string, engines: readonly EngineStatus[], rows: readonly Row[], lang?: Lang, allRows?: readonly Row[]) {
  lines.push(``, `## ${title}`, ``, `| ${HEAD.join(" | ")} |`, `|${HEAD.map(() => "---").join("|")}|`);
  for (const e of engines) {
    if (!e.availability.ok) {
      lines.push(`| ${e.id} | unavailable: ${e.availability.reason} |${" |".repeat(HEAD.length - 2)}`);
      continue;
    }
    const why = lang ? e.unavailableLanguages[lang] : undefined;
    if (why) {
      lines.push(`| ${e.id} | unavailable for ${lang}: ${why} |${" |".repeat(HEAD.length - 2)}`);
      continue;
    }
    const mine = rows.filter((r) => r.engine === e.id);
    if (mine.length === 0) continue;
    const failures = allRows ? aggregate(e.id, "all-clips", allRows.filter((r) => r.engine === e.id)).werWithFailures : undefined;
    lines.push(failures === undefined ? row(aggregate(e.id, group, mine)) : row(aggregate(e.id, group, mine), failures));
  }
  if (lang === "ar") {
    lines.push(``, `Arabic WER with spelling kept strict (no alef/ta marbuta/alef maqsura folding, digits as written):`, ``);
    for (const e of engines) {
      const mine = rows.filter((r) => r.engine === e.id);
      if (mine.length) lines.push(`- ${e.id}: ${pct(aggregate(e.id, group, mine).werStrict)}`);
    }
  }
}

/** Pairs each noise clip with the clean clip it repeats, per engine. Needs `repeatOf` ids. */
export function noisePairs(rows: readonly Row[], repeatOf: ReadonlyMap<string, string>) {
  const out: { engine: string; pairs: number; clean: number; noise: number; delta: number }[] = [];
  for (const engine of [...new Set(rows.map((r) => r.engine))]) {
    const byClip = new Map(rows.filter((r) => r.engine === engine && !r.error).map((r) => [r.clipId, r]));
    const pairs = [...repeatOf].flatMap(([noiseId, cleanId]) => {
      const n = byClip.get(noiseId);
      const c = byClip.get(cleanId);
      return n && c ? [{ n, c }] : [];
    });
    if (pairs.length === 0) continue;
    const mean = (f: (p: { n: Row; c: Row }) => number) => pairs.reduce((a, p) => a + f(p), 0) / pairs.length;
    out.push({ engine, pairs: pairs.length, clean: mean((p) => p.c.wer), noise: mean((p) => p.n.wer), delta: mean((p) => p.n.wer - p.c.wer) });
  }
  return out;
}

export interface ReportMeta {
  generatedAt: string;
  clipCount: number;
  /** noise clip id -> the clean clip it repeats. */
  repeatOf?: ReadonlyMap<string, string>;
}

/** Markdown summary. Headline: one table per language, then "all" over the clips every engine completed. Contains transcripts only for the `approved` list. */
export function markdownReport(out: BakeoffOutput, meta: ReportMeta): string {
  const lines: string[] = [`# Dictation bake-off`, ``, `Generated ${meta.generatedAt}. ${meta.clipCount} clips recorded. ⚠ = fewer than ${MIN_WORDS} words (WER) or ${MIN_TERMS} terms (term accuracy): too few to trust.`];
  const withVocab = out.engines.filter((e) => e.vocabulary);
  if (withVocab.length) {
    lines.push(``, `## Vocabulary handed to the "+" engines`, ``, `| Engine | Terms given | Terms it uses | Script answer terms among given | ...among used |`, `|---|---|---|---|---|`);
    for (const e of withVocab) lines.push(`| ${e.id} | ${e.vocabulary!.given} | ${e.vocabulary!.used} | ${e.vocabulary!.answersGiven} | ${e.vocabulary!.answersUsed} |`);
  }
  for (const [lang, title] of [["en", "English"], ["ar", "Arabic"], ["tr", "Turkish"]] as const) {
    const rows = out.rows.filter((r) => r.lang === lang);
    const anyUnavailable = out.engines.some((e) => e.unavailableLanguages[lang]);
    if (rows.length || anyUnavailable) table(lines, `${title} (headline)`, lang, out.engines, rows, lang);
  }
  const common = commonClipIds(out.rows);
  table(lines, `All languages: only the ${common.size} clips every listed engine completed`, "all", out.engines, out.rows.filter((r) => common.has(r.clipId)), undefined, out.rows);

  const categories = [...new Set(out.rows.map((r) => r.category))] as Category[];
  if (categories.length) {
    lines.push(``, `## WER by category (n = clips/words; term accuracy exact in brackets)`, ``, `| Engine | ${categories.join(" | ")} |`, `|---|${categories.map(() => "---").join("|")}|`);
    for (const e of out.engines.filter((x) => x.availability.ok)) {
      const cells = categories.map((c) => {
        const mine = out.rows.filter((r) => r.engine === e.id && r.category === c);
        if (!mine.length) return "-";
        const a = aggregate(e.id, c, mine);
        return `${werCell(a, a.wer)} (${a.termAccuracy === undefined ? "no terms" : termCell(a, a.termAccuracy)}) n=${a.clips}/${a.words}`;
      });
      lines.push(`| ${e.id} | ${cells.join(" | ")} |`);
    }
  }

  lines.push(``, `## Whole-sentence accuracy`, ``, `| Engine | short | overall | "approved" exactly? |`, `|---|---|---|---|`);
  for (const e of out.engines.filter((x) => x.availability.ok)) {
    const mine = out.rows.filter((r) => r.engine === e.id);
    if (!mine.length) continue;
    const short = mine.filter((r) => r.category === "short");
    const approved = mine.find((r) => r.category === "short" && r.reference.toLowerCase() === "approved");
    lines.push(`| ${e.id} | ${short.length ? pct(aggregate(e.id, "short", short).sentenceAccuracy) : "-"} | ${pct(aggregate(e.id, "all", mine).sentenceAccuracy)} | ${approved ? (approved.error ? "error" : approved.sentenceExact ? "yes" : `no, heard "${approved.hypothesis}"`) : "not recorded"} |`);
  }

  const streaming = out.rows.filter((r) => r.lagSeconds !== undefined && !r.error);
  if (streaming.length) {
    lines.push(``, `## Streaming latency (audio paced at real time)`, ``, `| Engine | Language | Clips | Mean time to first text (s) | Mean lag after the last audio chunk (s) |`, `|---|---|---|---|---|`);
    for (const engine of [...new Set(streaming.map((r) => r.engine))]) {
      for (const lang of ["en", "ar", "tr"] as const) {
        const rs = streaming.filter((r) => r.engine === engine && r.lang === lang);
        if (!rs.length) continue;
        const first = rs.filter((r) => r.firstDeltaSeconds !== undefined);
        lines.push(`| ${engine} | ${lang} | ${rs.length} | ${first.length ? (first.reduce((a, r) => a + r.firstDeltaSeconds!, 0) / first.length).toFixed(2) : "n/a"} | ${(rs.reduce((a, r) => a + r.lagSeconds!, 0) / rs.length).toFixed(2)} |`);
      }
    }
  }
  const pairs = noisePairs(out.rows, meta.repeatOf ?? new Map());
  if (pairs.length) {
    lines.push(``, `## Noise minus clean (the same sentence read twice)`, ``, `| Engine | Pairs | WER clean | WER noise | Noise minus clean |`, `|---|---|---|---|---|`);
    for (const p of pairs) lines.push(`| ${p.engine} | ${p.pairs}${p.pairs < 5 ? WARN : ""} | ${pct(p.clean)} | ${pct(p.noise)} | ${p.delta >= 0 ? "+" : ""}${(p.delta * 100).toFixed(1)} pts |`);
  }
  lines.push(``, `WER is corpus-level (total word errors / total reference words), lower is better; best match over the sentence's accepted spellings. Failures as 100% counts errored clips as all words wrong (in the all-languages table it covers every clip the engine was given, not only the common ones). \"False corrections\" counts list terms in the output that the reference does not contain; \"out of list\" terms are deliberately missing from the vocabulary. RTF = processing seconds / audio seconds; Engines whose timing is not a processing time (Apple's real-time replay, the cold Qwen3 command line, the paced stream) show n/a. Seconds are each runner's own figure: see the package README.`);
  return lines.join("\n") + "\n";
}
