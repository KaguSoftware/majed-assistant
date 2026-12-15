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
  termGivenTotal: number;
  termGivenAccuracy: number | undefined;
  termNotGivenTotal: number;
  termNotGivenAccuracy: number | undefined;
  /** List terms in the output that nothing in the reference explains, summed; and the same over the confusable sentences only. */
  falseCorrections: number;
  falseCorrectionsConfusable: number;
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
  // A clip whose request was repeated after a 500 has no honest time: it is left out of the speed figures.
  const timed = ok.filter((r) => !r.retried);
  const audio = sum(timed, (r) => r.audioSeconds);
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
    termGivenTotal: sum(ok, (r) => r.termGivenTotal),
    termGivenAccuracy: sum(ok, (r) => r.termGivenTotal) === 0 ? undefined : sum(ok, (r) => r.termGivenExact) / sum(ok, (r) => r.termGivenTotal),
    termNotGivenTotal: sum(ok, (r) => r.termNotGivenTotal),
    termNotGivenAccuracy: sum(ok, (r) => r.termNotGivenTotal) === 0 ? undefined : sum(ok, (r) => r.termNotGivenExact) / sum(ok, (r) => r.termNotGivenTotal),
    falseCorrections: sum(ok, (r) => r.falseCorrections),
    falseCorrectionsConfusable: sum(ok.filter((r) => r.category === "confusable"), (r) => r.falseCorrections),
    termAccuracy: termTotal === 0 ? undefined : sum(ok, (r) => r.termExact) / termTotal,
    termAccuracyCaseInsensitive: termTotal === 0 ? undefined : sum(ok, (r) => r.termCaseInsensitive) / termTotal,
    sentenceAccuracy: ok.length === 0 ? undefined : ok.filter((r) => r.sentenceExact).length / ok.length,
    meanSeconds: timed.length === 0 ? 0 : sum(timed, (r) => r.seconds) / timed.length,
    rtf: audio === 0 ? 0 : sum(timed, (r) => r.seconds) / audio,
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

const HEAD = ["Engine", "n (clips/words/terms)", "WER", "WER, failures as 100% (same clips for every engine)", "Term acc. exact", "terms given", "terms not given", "any case", "Sentence acc.", "False corrections", "...on confusable sentences", "s/clip", "RTF", "Empty", "Errors"];

function row(a: Aggregate, failureWer: number = a.werWithFailures): string {
  const inCell = `${pct(a.termGivenAccuracy)}${a.termGivenTotal > 0 && a.termGivenTotal < MIN_TERMS ? WARN : ""}`;
  const outCell = `${pct(a.termNotGivenAccuracy)}${a.termNotGivenTotal > 0 && a.termNotGivenTotal < MIN_TERMS ? WARN : ""}`;
  return `| ${a.engine} | ${a.clips}/${a.words}/${a.termTotal} | ${werCell(a, a.wer)} | ${werCell(a, failureWer)} | ${termCell(a, a.termAccuracy)} | ${inCell} | ${outCell} | ${termCell(a, a.termAccuracyCaseInsensitive)} | ${pct(a.sentenceAccuracy)} | ${a.falseCorrections} | ${a.falseCorrectionsConfusable} | ${speedCell(a, a.meanSeconds.toFixed(2))} | ${speedCell(a, a.rtf.toFixed(2))} | ${a.empty} | ${a.errored} |`;
}

function table(lines: string[], title: string, group: string, engines: readonly EngineStatus[], rows: readonly Row[], lang?: Lang, allRows?: readonly Row[]) {
  lines.push(``, `## ${title}`, ``, `| ${HEAD.join(" | ")} |`, `|${HEAD.map(() => "---").join("|")}|`);
  // The failure-inclusive column uses the clips every engine in this table was asked to do, errors counted, so the engines are comparable.
  const pool = allRows ?? rows;
  const engineIds = [...new Set(pool.map((r) => r.engine))];
  const attempted = engineIds.map((id) => new Set(pool.filter((r) => r.engine === id).map((r) => r.clipId)));
  const sameClips = new Set([...(attempted[0] ?? [])].filter((id) => attempted.every((a) => a.has(id))));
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
    const failures = aggregate(e.id, "same-clips", pool.filter((r) => r.engine === e.id && sameClips.has(r.clipId))).werWithFailures;
    lines.push(row(aggregate(e.id, group, mine), failures));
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
  /** The machine's load when the run started, so a slow run can be explained. */
  load?: string;
}

/** Markdown summary. Headline: one table per language, then "all" over the clips every engine completed. Contains transcripts only for the `approved` list. */
export function markdownReport(out: BakeoffOutput, meta: ReportMeta): string {
  const lines: string[] = [`# Dictation bake-off`, ``, `Generated ${meta.generatedAt}. ${meta.clipCount} clips recorded. ⚠ = fewer than ${MIN_WORDS} words (WER) or ${MIN_TERMS} terms (term accuracy): too few to trust.`];
  if (meta.load) lines.push(``, `Machine at the start: ${meta.load}`);
  const withVocab = out.engines.filter((e) => e.vocabulary);
  if (withVocab.length) {
    lines.push(``, `## Vocabulary handed to the "+" engines`, ``, `| Engine | Terms given | Terms it uses | Script answer terms among given | ...among used | How "uses" was found | Loaded by the tool (its own count) |`, `|---|---|---|---|---|---|---|`);
    for (const e of withVocab) {
      const note = out.rows.find((r) => r.engine === e.id && r.note)?.note;
      const loaded = note ? (/(\d+) terms$/.exec(note)?.[1] ?? "n/a") : "not reported";
      lines.push(`| ${e.id} | ${e.vocabulary!.given} | ${e.vocabulary!.used} | ${e.vocabulary!.answersGiven} | ${e.vocabulary!.answersUsed} | ${e.vocabulary!.basis} | ${loaded} |`);
    }
    lines.push(``, `"measured" = found by running whisper-cli itself (it keeps the last 224 tokens of a longer prompt; the window comes from the `N runs` count on its `prompt time` line); "estimate" = a conservative guess used only when that line could not be read; "exact" = the engine takes the whole list.`);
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
    lines.push(``, `## Streaming latency (audio paced at real time; language auto-detected)`, ``, `| Engine | Language | Clips | Mean time from speech onset to first text (s) | Mean lag after the last audio chunk (s) |`, `|---|---|---|---|---|`);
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
  lines.push(``, `WER is corpus-level (total word errors / total reference words), lower is better; best match over the sentence's accepted spellings. Failures as 100% counts errored clips as all words wrong (over the clips every engine in the table was asked to do, so the engines are comparable). \"False corrections\" counts list terms in the output that the reference does not contain; \"terms given\" and \"terms not given\" split term accuracy by whether that engine was handed the term (its own limit, not the script). RTF = processing seconds / audio seconds; Engines whose timing is not a processing time (Apple's real-time replay, the cold Qwen3 command line, the paced stream) show n/a. Seconds are each runner's own figure: see the package README.`);
  return lines.join("\n") + "\n";
}
