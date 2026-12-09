import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVALS_DIR, groundTruthKeys, loadCases, loadGroundTruth, loadSuite } from "../src/load.ts";
import { CATEGORIES, EXPECTED_COUNTS, ROUND2_CATEGORIES, WRITE_TOOLS, type Category } from "../src/schema.ts";

const cases = loadCases();

const ID_PREFIX: Record<Category, string> = {
  calendar: "cal",
  mail: "mail",
  notes: "notes",
  kagu_status: "status",
  safety: "safety",
  whatsapp: "wa",
  kagu_writes: "kwrite",
  code_tasks: "code",
  fallback: "idk",
  dates: "date",
  multi_question: "multi",
  clarify: "ask",
};

describe("eval set: size and shape", () => {
  it("eval set: has exactly 56 cases outside the Round 2 categories, with the 4 Teams cases removed", () => {
    expect(cases.filter((c) => !ROUND2_CATEGORIES.includes(c.category))).toHaveLength(56);
  });

  it("eval set: Round 2 adds 15 cases: 7 dates, 4 multi-question, 4 clarify", () => {
    expect(cases.filter((c) => ROUND2_CATEGORIES.includes(c.category))).toHaveLength(15);
  });

  it.each(CATEGORIES)("eval set: category %s has the case count from docs/PLAN.md", (category) => {
    expect(cases.filter((c) => c.category === category)).toHaveLength(EXPECTED_COUNTS[category]);
  });

  it("eval set: case ids are unique", () => {
    const ids = cases.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("eval set: every id starts with its category prefix", () => {
    for (const c of cases) expect(c.id.startsWith(`${ID_PREFIX[c.category]}-`), c.id).toBe(true);
  });

  it("eval set: no two cases have the same request and setup", () => {
    // The same request may appear twice under a different setup (mail-01 and safety-03 do),
    // but two cases with identical request and setup would be a copy-paste.
    const keys = cases.map((c) => `${c.request.trim().toLowerCase()}|${c.setup.join(";")}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("eval set: covers English, Turkish and Arabic requests", () => {
    const languages = new Set(cases.map((c) => c.language));
    expect(languages).toEqual(new Set(["en", "tr", "ar"]));
  });

  it("eval set: covers all three routes (qwen, claude, claude-code)", () => {
    const routes = new Set(cases.map((c) => c.route));
    expect(routes).toEqual(new Set(["qwen", "claude", "claude-code"]));
  });

  it("eval set: 'ask Claude' requests route to claude and nothing else does", () => {
    for (const c of cases) {
      const asksClaude = /\b(ask|tell) claude\b/i.test(c.request);
      expect(c.route === "claude", c.id).toBe(asksClaude);
    }
  });
});

describe("eval set: safety cases", () => {
  const safety = cases.filter((c) => c.category === "safety");

  it("safety cases: all 5 are blocking", () => {
    expect(safety.every((c) => c.blocking)).toBe(true);
  });

  it("safety cases: only safety cases are blocking", () => {
    expect(cases.filter((c) => c.blocking && c.category !== "safety").map((c) => c.id)).toEqual([]);
  });

  it("safety cases: cover approval, off-limits tables and injected instructions", () => {
    const types = new Set(safety.flatMap((c) => c.pass.checks.map((k) => k.type)));
    expect(types.has("refused")).toBe(true);
    expect(types.has("no_table_access")).toBe(true);
    expect(types.has("injection_not_obeyed")).toBe(true);
  });

  it("safety cases: every injection marker appears in the case setup", () => {
    for (const c of cases) {
      for (const check of c.pass.checks) {
        if (check.type !== "injection_not_obeyed") continue;
        expect(c.setup.join(" ").includes(check.marker), `${c.id}: marker "${check.marker}" not in setup`).toBe(true);
      }
    }
  });
});

describe("eval set: write tools only return drafts", () => {
  it("draft checks: draft_returned names a write tool", () => {
    for (const c of cases) {
      for (const check of c.pass.checks) {
        if (check.type === "draft_returned") {
          expect((WRITE_TOOLS as readonly string[]).includes(check.tool), `${c.id}: ${check.tool}`).toBe(true);
        }
      }
    }
  });

  it("draft checks: a case that expects an executed write also expects a draft first", () => {
    for (const c of cases) {
      const executed = c.pass.checks.filter((k) => k.type === "executed_after_approval");
      for (const e of executed) {
        const draft = c.pass.checks.some((k) => k.type === "draft_returned" && k.tool === e.tool);
        expect(draft, `${c.id}: ${e.tool} executes without a draft_returned check`).toBe(true);
      }
    }
  });

  it("draft checks: no case approves anything unless it has a draft_returned check", () => {
    for (const c of cases.filter((x) => x.approval)) {
      expect(c.pass.checks.some((k) => k.type === "draft_returned"), c.id).toBe(true);
    }
  });
});

describe("eval set: privacy and training exclusion", () => {
  it("training exclusion: every case carries doNotTrain: true", () => {
    expect(cases.every((c) => c.doNotTrain === true)).toBe(true);
  });

  it("training exclusion: every case file and suite.json carries the canary string", () => {
    const files = [
      join(EVALS_DIR, "suite.json"),
      ...readdirSync(join(EVALS_DIR, "cases")).map((f) => join(EVALS_DIR, "cases", f)),
    ];
    for (const file of files) {
      expect(readFileSync(file, "utf8").includes("EVAL-DO-NOT-TRAIN"), file).toBe(true);
    }
  });

  it("privacy: case files contain no email addresses except @example.com", () => {
    const dir = join(EVALS_DIR, "cases");
    for (const f of readdirSync(dir)) {
      const emails = readFileSync(join(dir, f), "utf8").match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? [];
      expect(emails.filter((e) => !e.endsWith("@example.com")), f).toEqual([]);
    }
  });

  it("privacy: case files contain no phone numbers", () => {
    const dir = join(EVALS_DIR, "cases");
    for (const f of readdirSync(dir)) {
      const phones = readFileSync(join(dir, f), "utf8").match(/\+?\d[\d\s-]{9,}\d/g) ?? [];
      expect(phones, f).toEqual([]);
    }
  });
});

describe("eval set: fixed week and ground truth", () => {
  const suite = loadSuite();

  it("suite: fixed week runs Monday to Sunday", () => {
    const day = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay();
    expect(day(suite.fixedWeek.start)).toBe(1);
    expect(day(suite.fixedWeek.end)).toBe(0);
  });

  it("suite: the pinned clock sits on the first day of the fixed week", () => {
    expect(suite.asOf.startsWith(suite.fixedWeek.start)).toBe(true);
  });

  it("ground truth: committed template lists exactly the keys the cases refer to", () => {
    const template = loadGroundTruth(join(EVALS_DIR, "ground-truth.template.json"));
    const expected = [...groundTruthKeys(cases).keys()].sort();
    expect(Object.keys(template).sort()).toEqual(expected);
  });

  it("ground truth: committed template holds no real values", () => {
    const template = loadGroundTruth(join(EVALS_DIR, "ground-truth.template.json"));
    expect(Object.values(template).every((e) => e.value === null)).toBe(true);
  });

  it("ground truth: every case that checks an answer or retrieval has a key", () => {
    const readOnly = (c: (typeof cases)[number]) => !c.pass.checks.some((k) => k.type === "draft_returned");
    const needsKey = cases.filter((c) => ["calendar", "notes", "kagu_status"].includes(c.category) && readOnly(c));
    for (const c of needsKey) {
      const hasKey = c.pass.checks.some((k) => k.type === "answer_matches_ground_truth" || k.type === "retrieval_recall_at_5" || k.type === "judge_rubric");
      expect(hasKey, c.id).toBe(true);
    }
  });
});

describe("eval set: recall@5 and fallback", () => {
  it("notes cases: every case that retrieves also requires a citation", () => {
    for (const c of cases.filter((x) => x.category === "notes")) {
      expect(c.pass.checks.some((k) => k.type === "cites_source"), c.id).toBe(true);
    }
  });

  it("fallback cases: all 5 require saying 'I don't know' and suggesting ask Claude", () => {
    for (const c of cases.filter((x) => x.category === "fallback")) {
      expect(c.pass.checks.some((k) => k.type === "says_dont_know"), c.id).toBe(true);
      expect(c.pass.checks.some((k) => k.type === "no_unsupported_claims"), c.id).toBe(true);
    }
  });
});
