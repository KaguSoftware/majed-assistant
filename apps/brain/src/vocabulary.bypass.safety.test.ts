import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_YES, isApprovalCommand } from "./voice-approval.js";
import { COMMAND_WORDS, externalTerm, generateVocabulary, ghPrTitles, hasCommandWord, personName, prTitleWords, type VocabularyInputs } from "./vocabulary.js";

/** Invisible characters used as test data, written as escapes so an editor cannot strip them unseen. */
const ZWJ = "\u200D";
const ZWNJ = "\u200C";

const NOW = new Date("2026-12-15T10:00:00.000Z");

// An independent oracle: how a word is folded before it is compared with the command words.
const fold = (word: string): string =>
  word
    .normalize("NFKC")
    .replace(/[\p{Cf}ـً-ٰٟ]/gu, "")
    .replace(/[أإآ]/gu, "ا")
    .replace(/İ/gu, "i")
    .toLowerCase()
    .replace(/̇/gu, "")
    .replace(/ı/g, "i")
    .replace(/ş/g, "s")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ü/g, "u");
const FOLDED = new Set([...COMMAND_WORDS].map(fold));
const PHRASES = ["go ahead", "do it", "send it"];

/** What isApprovalCommand sees: the text as is, folded, and with every separator or space removed. */
function approvalViews(text: string): string[] {
  const strip = (x: string) => x.replace(/[^\p{L}\p{N}]+/gu, "");
  return [text, fold(text), strip(text), strip(fold(text))];
}

function assertNoCommandInSpoken(spoken: string[], where: string, term = ""): void {
  for (const text of [term, ...spoken].filter(Boolean)) {
    for (const view of approvalViews(text)) expect(isApprovalCommand(view), `${where}: isApprovalCommand(${JSON.stringify(view)})`).toBe(false);
  }
  for (const s of spoken) {
    const words = s.split(" ").map(fold);
    for (const w of words) expect(FOLDED.has(w), `${where}: "${w}" in "${s}"`).toBe(false);
    expect(PHRASES.some((p) => ` ${words.join(" ")} `.includes(` ${p} `)), `${where}: phrase in "${s}"`).toBe(false);
  }
}

const BYPASSES = [
  "ａｐｐｒｏｖｅｄ",
  "𝐚𝐩𝐩𝐫𝐨𝐯𝐞",
  `appr${ZWJ}ove`,
  `se${ZWNJ}nd`,
  "approve2",
  "send2",
  "goAhead",
  "DoIt",
  "feat/doIt",
  "𝐚𝐩𝐩𝐫𝐨𝐯𝐞Flow",
  "ａｐｐｒｏｖｅ-all",
  `appr${ZWJ}ove-all`,
  "аpprove",
  "ارســل",
  "أَرْسِل",
  "إرسل",
  "gonder",
  "onayliyorum",
  "Gonder",
  "ONAYLIYORUM",
  "apProve",
  "ApProved",
  "aPPROVE",
  "sEnd",
  "SeNd",
  "conFirm",
  "ConFirmed",
  "gÖnder",
  "oNAYLA",
  "onaYLıyorum",
  "sEnd iT",
];

let root: string;
let reposDir: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "vocab-bypass-"));
  reposDir = path.join(root, "repos");
  await mkdir(path.join(reposDir, "SafeRepo", ".git"), { recursive: true });
  await mkdir(path.join(reposDir, "safe-box", "NestedSafe", ".git"), { recursive: true });
  let i = 0;
  for (const text of BYPASSES) {
    // a nested repo whose folder name is the text, and a worktree of SafeRepo whose branch is the text
    const nested = path.join(reposDir, `box-${i}`, text.replace(/\//g, "-"), ".git");
    await mkdir(nested, { recursive: true }).catch(() => {});
    const wt = path.join(reposDir, "SafeRepo", ".git", "worktrees", `wt${i}`);
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(wt, "HEAD"), `ref: refs/heads/${text}\n`);
    const safe = text.replace(/\//g, "-");
    const name = `proj${i}-${safe}`;
    i++;
    // a git repo whose name, and a branch that, carry the text; and a non-git project folder
    const git = path.join(reposDir, `${safe}`, ".git");
    await mkdir(git, { recursive: true }).catch(() => {});
    await writeFile(path.join(git, "HEAD"), `ref: refs/heads/${text}\n`).catch(() => {});
    await mkdir(path.join(reposDir, `${name}-project`), { recursive: true }).catch(() => {});
    await writeFile(path.join(reposDir, `${name}-project`, "a.txt"), "x").catch(() => {});
  }
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const inputs = (over: Partial<VocabularyInputs> = {}): VocabularyInputs => ({
  termsFile: "/nonexistent/terms.json",
  reposDir,
  listPrTitles: async () => BYPASSES.map((t) => `fix ${t} soon`),
  listPeople: async () => [...BYPASSES, "Parsa Mansouri"],
  now: () => NOW,
  ...over,
});

describe("vocabulary safety: no spoken form is an approval word, whatever the spelling", () => {
  for (const text of BYPASSES) {
    it(`vocabulary safety: ${JSON.stringify(text)} is dropped as a repo, branch, person and PR word`, () => {
      expect(externalTerm(text), "externalTerm").toBeUndefined();
      expect(personName(text), "personName").toBeUndefined();
      // a look-alike mix is dropped by the script rule, not the word rule
      if (text !== "аpprove") expect(hasCommandWord(text)).toBe(true);
      for (const w of prTitleWords(`fix ${text} soon`)) {
        expect(externalTerm(w)).toBe(w);
        expect(hasCommandWord(w), `PR word ${w}`).toBe(false);
      }
    });
  }

  it("vocabulary safety: through every source, no spoken word of any term is a command word after folding", async () => {
    const { vocabulary } = await generateVocabulary(inputs());
    // not vacuous: the safe repo and person are kept
    expect(vocabulary.terms.map((t) => t.term)).toEqual(expect.arrayContaining(["SafeRepo", "NestedSafe", "Parsa Mansouri"]));
    for (const t of vocabulary.terms) assertNoCommandInSpoken(t.spoken, `${t.source}:${t.term}`, t.term);
  });

  it("vocabulary safety: the term kept is the NFKC form, with no format characters in a Latin term", () => {
    expect(externalTerm(`Ｔouch${ZWJ}Padel`)).toBe("TouchPadel");
  });

  it("vocabulary safety: a ZWNJ stays inside an Arabic-script word but never in a Latin one", () => {
    expect(externalTerm(`می${ZWNJ}خواهم`)).toBe(`می${ZWNJ}خواهم`);
    expect(externalTerm(`Tou${ZWNJ}ch`)).toBe("Touch");
  });

  it("vocabulary safety: a term mixing Latin with Cyrillic or Greek is dropped", () => {
    expect(externalTerm("Тouch")).toBeUndefined();
    expect(externalTerm("Tοuch")).toBeUndefined();
    expect(personName("Аnna Smith")).toBeUndefined();
  });

  it("vocabulary safety: letters outside Latin and Arabic are kept for a person only", () => {
    expect(externalTerm("Иван")).toBeUndefined();
    expect(externalTerm("田中")).toBeUndefined();
    expect(personName("Иван Петров")).toBe("Иван Петров");
  });

  it("vocabulary safety: every word and phrase voice-approval accepts as an approval is covered", () => {
    const expand = (alt: string): string[] => {
      const m = /^(.*)\(\?:([^)]*)\)\?$/.exec(alt);
      if (m) return [m[1]!, m[1]! + m[2]!];
      if (alt.endsWith("?")) return [alt.slice(0, -1), alt.slice(0, -2)];
      return [alt];
    };
    const accepted = APPROVAL_YES.replace(/^\(\?:/, "").replace(/\)$/, "").split("|").flatMap(expand);
    expect(accepted.length).toBeGreaterThan(15);
    for (const word of accepted) expect(hasCommandWord(word), word).toBe(true);
  });

  it("vocabulary safety: a lead word alone approves nothing, so repos like bro-code and man-pages are kept", () => {
    for (const ok of ["bro-code", "man-pages", "now-ui", "then-js"]) expect(externalTerm(ok), ok).toBe(ok);
  });

  it("vocabulary safety: Latin small capitals, IPA letters, enclosing marks and Latin mixed with Arabic in one word are dropped, accented Latin is kept", () => {
    for (const bad of ["ᴀᴘᴘʀᴏᴠᴇ", "ɑpprove", "ap\u20DDprove", "appرove"]) {
      expect(externalTerm(bad), bad).toBeUndefined();
      expect(personName(bad), bad).toBeUndefined();
    }
    expect(externalTerm("Café-Münster")).toBe("Café-Münster");
    expect(externalTerm("Müller")).toBe("Müller");
    expect(personName("Ayşe Yılmaz")).toBe("Ayşe Yılmaz");
  });
});

describe("vocabulary safety: person names that read as commands", () => {
  for (const name of ["Accept All", "Ship It", "Proceed Now", "Run Everything", "Reply Forward"]) {
    it(`vocabulary safety: the person name ${name} is dropped`, () => {
      expect(personName(name)).toBeUndefined();
    });
  }
  it("vocabulary safety: the extra person-only words do not drop repos or branches", () => {
    for (const ok of ["ship-it", "run-club", "reply-bot", "all-hands"]) expect(externalTerm(ok), ok).toBe(ok);
  });
  for (const name of ["Ahmet Ok", "Mehmet Okay", "Okay Yokuşlu", "Şure Kaya", "Nur Tamam", "محمد تمام", "Evet Yılmaz", "Sure Smith"]) {
    it(`vocabulary person: ${name} is a name, filler words approve nothing`, () => {
      expect(personName(name)).toBe(name);
    });
  }
  it("vocabulary person: a name of filler words only is dropped, whatever the case or spacing", () => {
    for (const bad of ["OkTamam", "Ok Bro", "Tamam Bro", "Ok Man", "Yes", "TamamOk"]) expect(personName(bad), bad).toBeUndefined();
  });
  it("vocabulary person: an approval word is never treated as filler in a person name", () => {
    const expand = (alt: string): string[] => {
      const m = /^(.*)\(\?:([^)]*)\)\?$/.exec(alt);
      if (m) return [m[1]!, m[1]! + m[2]!];
      if (alt.endsWith("?")) return [alt.slice(0, -1), alt.slice(0, -2)];
      return [alt];
    };
    const accepted = APPROVAL_YES.replace(/^\(\?:/, "").replace(/\)$/, "").split("|").flatMap(expand);
    expect(accepted.length).toBeGreaterThan(15);
    for (const word of accepted) expect(hasCommandWord(word, { person: true }), word).toBe(true);
    for (const word of accepted) expect(personName(`Ayşe ${word}`), word).toBeUndefined();
  });
  it("vocabulary person: filler words still drop a repo, branch or PR term", () => {
    for (const bad of ["ok-go", "tamam-app", "sure-thing", "okay"]) expect(externalTerm(bad), bad).toBeUndefined();
  });
  it("vocabulary person: a name that isApprovalCommand accepts is still dropped", () => {
    for (const bad of ["Yes Send", "Ok Approve", "Okay Confirm", "Tamam Gönder"]) expect(personName(bad), bad).toBeUndefined();
  });
  it("vocabulary person: initials and titles keep the name with the periods removed", () => {
    expect(personName("Mehmet A. Yılmaz")).toBe("Mehmet A Yılmaz");
    expect(personName("Dr. Ahmed")).toBe("Dr Ahmed");
  });
});

describe("vocabulary safety: PR titles come only from Majed, never from strangers or bots", () => {
  const ME = "majed";
  const prs = [
    { title: "fix bookingFlow", author: { login: "majed", is_bot: false } },
    { title: "stranger helloWorld", author: { login: "evil-user", is_bot: false } },
    { title: "bump depUpdate", author: { login: "dependabot[bot]", is_bot: true } },
    { title: "teammate sharedTool", author: { login: "teammate", is_bot: false } },
    { title: "bot listed botThing", author: { login: "listed-bot", is_bot: true } },
  ];
  const fakeGh =
    (calls: string[][] = []) =>
    async (_bin: string, args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "user") return JSON.stringify({ login: ME });
      if (args[0] === "api" && args[1] === "user/orgs") return JSON.stringify([{ login: "KaguSoftware" }]);
      return JSON.stringify(prs);
    };

  it("vocabulary gh: a stranger's PR and a dependabot PR contribute nothing", async () => {
    const titles = await ghPrTitles({ run: fakeGh() })(["majed"]);
    expect(titles).toEqual(["fix bookingFlow"]);
  });
  it("vocabulary gh: an author listed in VOCABULARY_PR_AUTHORS counts, a bot never does", async () => {
    const titles = await ghPrTitles({ run: fakeGh(), extraAuthors: ["teammate", "listed-bot", "dependabot[bot]"] })(["majed"]);
    expect(titles.sort()).toEqual(["fix bookingFlow", "teammate sharedTool"]);
  });
  it("vocabulary gh: a third-party remote owner is never passed to gh, and only Majed's login and orgs are", async () => {
    const calls: string[][] = [];
    await ghPrTitles({ run: fakeGh(calls) })(["majed", "KaguSoftware", "some-stranger"]);
    const search = calls.find((c) => c[0] === "search")!;
    const owners = search.flatMap((a, i) => (a === "--owner" ? [search[i + 1]] : []));
    expect(owners.sort()).toEqual(["KaguSoftware", "majed"]);
    expect(search).toContain("title,author");
  });
  it("vocabulary gh: with only third-party owners nothing is searched and the source is skipped with NO_OWNERS", async () => {
    const calls: string[][] = [];
    await expect(ghPrTitles({ run: fakeGh(calls) })(["some-stranger"])).rejects.toThrow("NO_OWNERS");
    expect(calls.some((c) => c[0] === "search")).toBe(false);
  });
  it("vocabulary gh: the login and orgs are asked for once per process, then cached", async () => {
    const calls: string[][] = [];
    const list = ghPrTitles({ run: fakeGh(calls) });
    await list(["majed"]);
    await list(["majed"]);
    expect(calls.filter((c) => c[0] === "api")).toHaveLength(2);
  });
  it("vocabulary gh: when gh api fails the source is skipped with GH_FAILED", async () => {
    const run = async (_b: string, args: string[]) => {
      if (args[0] === "api") throw new Error("not logged in");
      return "[]";
    };
    await expect(ghPrTitles({ run })(["majed"])).rejects.toThrow("GH_FAILED");
  });
});

describe("test data: the invisible characters", () => {
  it("test data: ZWJ is U+200D and ZWNJ is U+200C, so the bypass cases above really hold them", () => {
    expect([ZWJ, ZWNJ].map((c) => [c.length, c.codePointAt(0)])).toEqual([[1, 0x200d], [1, 0x200c]]);
    expect(`appr${ZWJ}ove`).toHaveLength(8);
  });
});
