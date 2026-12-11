import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixHeardTerms, loadTerms, termsSection, type Term } from "./terms.js";
import { testBrain } from "./testing/fakes.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const TERMS: Term[] = [
  { term: "Kagu OS", means: "the Kagu team's internal app", heardAs: ["cargo OS", "Google OS"], repo: "kagu-os" },
  { term: "KAGU", means: "Majed's company" },
];

describe("terms", () => {
  it("terms: 'cargo OS' and 'Google OS' from speech become Kagu OS, whatever the case (11 Dec)", () => {
    expect(fixHeardTerms("tell Claude to fix the cargo OS app", TERMS)).toBe("tell Claude to fix the Kagu OS app");
    expect(fixHeardTerms("check out Google  os, it's just a website", TERMS)).toBe("check out Kagu OS, it's just a website");
    expect(fixHeardTerms("No CARGO OS.", TERMS)).toBe("No Kagu OS.");
  });

  it("terms: a heard-as phrase only counts as whole words", () => {
    expect(fixHeardTerms("supercargo OSX and Google search", TERMS)).toBe("supercargo OSX and Google search");
  });

  it("terms: the system prompt section names each term, what it means, how speech mishears it and its repo", () => {
    const section = termsSection(TERMS);
    expect(section).toContain("## Words Majed uses");
    expect(section).toContain('- Kagu OS: the Kagu team\'s internal app. Speech-to-text may write it as "cargo OS" or "Google OS". Its code repo is kagu-os.');
    expect(section).toContain("- KAGU: Majed's company.");
    expect(termsSection([])).toBe("");
  });

  it("terms: the shipped prompts/terms.json is valid and maps Kagu OS to the kagu-os repo", async () => {
    const { terms, problem } = await loadTerms(path.join(REPO_ROOT, "prompts/terms.json"));
    expect(problem).toBeUndefined();
    expect(terms.find((t) => t.term === "Kagu OS")).toMatchObject({ repo: "kagu-os" });
    expect(fixHeardTerms("the cargo OS app", terms)).toBe("the Kagu OS app");
  });

  it("terms: a missing file means no terms, and a broken one says what is wrong instead of stopping the brain", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "terms-"));
    expect(await loadTerms(path.join(dir, "none.json"))).toEqual({ terms: [] });
    writeFileSync(path.join(dir, "bad.json"), '{"terms": [{"term": ""}]}');
    const bad = await loadTerms(path.join(dir, "bad.json"));
    expect(bad.terms).toEqual([]);
    expect(bad.problem).toMatch(/bad\.json/);
  });

  it("brain: the model hears Kagu OS when speech wrote cargo OS, and the stored request keeps what was heard", async () => {
    const t = testBrain({ ollama: [{ content: "On it." }], terms: TERMS });
    const { events } = await t.chat("send Claude a task for the cargo OS app");
    const sent = t.ollama.requests[0]?.messages.at(-1)?.content ?? "";
    expect(sent).toContain("send Claude a task for the Kagu OS app");
    expect(sent).not.toContain("cargo");
    const started = events.find((e) => e.type === "turn.started");
    if (started?.type !== "turn.started") throw new Error("no turn.started");
    expect(t.store.turns(started.conversationId).map((turn) => turn.request)).toEqual(["send Claude a task for the cargo OS app"]);
  });
});
