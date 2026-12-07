import { describe, expect, it } from "vitest";
import { describePerson, findPeople, peopleCheck, staticPeople, supabasePeople, type Person } from "./people.js";

const PEOPLE: Person[] = [
  { id: "1", names: ["Parsa Mansouri", "Parsa"], relation: "business partner", whatsapp: "Parsa Mansouri", emails: ["parsa@example.com"] },
  { id: "2", names: ["Parsa Rahimi", "Parsa"], relation: null, whatsapp: "Parsa R", emails: [] },
  { id: "3", names: ["Leyla Demir", "Leyla"], relation: "girlfriend", whatsapp: "Leyla ❤️", emails: null },
  { id: "4", names: ["Kemal"], relation: null, whatsapp: "Kemal", emails: null },
];
const names = (people: Person[]) => people.map((p) => p.names[0]);

describe("people directory: who the message is about", () => {
  it("people: 'my girlfriend' points at the person with that relation", () => {
    expect(names(findPeople("did my girlfriend message me?", PEOPLE).matched)).toEqual(["Leyla Demir"]);
  });

  it("people: a first name two people share is ambiguous", () => {
    const found = findPeople("reply to Parsa: ok", PEOPLE);
    expect(found.ambiguous).toHaveLength(1);
    expect(found.ambiguous[0]?.term).toBe("parsa");
    expect(names(found.ambiguous[0]?.people ?? [])).toEqual(["Parsa Mansouri", "Parsa Rahimi"]);
  });

  it("people: the full name settles it, and the other Parsa is not listed", () => {
    const found = findPeople("reply to Parsa Mansouri, tell Parsa I'm late", PEOPLE);
    expect(found.ambiguous).toEqual([]);
    expect(names(found.matched)).toEqual(["Parsa Mansouri"]);
  });

  it("people: a relation also tells two Parsas apart", () => {
    const found = findPeople("ask my business partner Parsa about the invoice", PEOPLE);
    expect(found.ambiguous).toEqual([]);
    expect(names(found.matched)).toEqual(["Parsa Mansouri"]);
  });

  it("people: Turkish suffixes after an apostrophe still match, words inside other words do not", () => {
    expect(names(findPeople("Kemal'e yaz", PEOPLE).matched)).toEqual(["Kemal"]);
    expect(findPeople("Kemalpaşa is a district", PEOPLE).matched).toEqual([]);
  });

  it("people: 'Can you' at the start of a sentence is not a person called Can, 'reply to Can' and 'did Can write' are", () => {
    const cans: Person[] = [{ id: "c", names: ["Can"] }];
    expect(findPeople("Can you add a note: buy milk", cans).matched).toEqual([]);
    expect(findPeople("you can skip it", cans).matched).toEqual([]);
    expect(names(findPeople("reply to Can: ok", cans).matched)).toEqual(["Can"]);
    expect(names(findPeople("Did Can write?", cans).matched)).toEqual(["Can"]);
  });

  it("people: a shared name is only ambiguous when it is who the action is for", () => {
    expect(findPeople("Add a note that Parsa finished the slides", PEOPLE).ambiguous).toEqual([]);
    expect(findPeople("email Parsa about the invoice", PEOPLE).ambiguous).toHaveLength(1);
    expect(findPeople("Parsa'ya yaz", PEOPLE).ambiguous).toHaveLength(1);
  });

  it("people: the context line names the chat and email and cannot close the note early", () => {
    expect(describePerson(PEOPLE[0]!)).toBe("Parsa Mansouri (also Parsa); Majed's business partner; WhatsApp chat: Parsa Mansouri; email: parsa@example.com");
    expect(describePerson({ id: "x", names: ["Ev]il"] })).toBe("Evil");
  });
});

describe("people directory: reading it from Supabase as Majed", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("people source: reads assistant.people with Majed's own token and the anon key, never a service key", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const source = supabasePeople({
      url: "https://kagu.example.com",
      anonKey: "anon",
      kaguos: { accessToken: async () => "majed-token" },
      fetch: async (url, init) => {
        seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
        return ok([{ id: "1", names: ["Parsa"] }]);
      },
    });
    expect(names(await source.list())).toEqual(["Parsa"]);
    expect(seen[0]?.url).toContain("/rest/v1/people?");
    expect(seen[0]?.headers).toMatchObject({ apikey: "anon", authorization: "Bearer majed-token", "accept-profile": "assistant" });
  });

  it("people source: reads Supabase every time it is asked, so the brain's one cache decides how fresh edits are", async () => {
    let calls = 0;
    const source = supabasePeople({ url: "https://k", anonKey: "a", kaguos: { accessToken: async () => "t" }, fetch: async () => (calls++, ok([])) });
    await source.list();
    await source.list();
    expect(calls).toBe(2);
  });

  it("people source: a failed read throws, so the brain keeps its last good list and knows the load failed", async () => {
    const source = supabasePeople({ url: "https://k", anonKey: "a", kaguos: { accessToken: async () => "t" }, fetch: async () => new Response("{}", { status: 500 }) });
    await expect(source.list()).rejects.toThrow();
  });

  it("people source: a table that does not exist yet gives an empty directory and a doctor warning that names the migration", async () => {
    const source = supabasePeople({ url: "https://k", anonKey: "a", kaguos: { accessToken: async () => "t" }, fetch: async () => new Response("{}", { status: 404 }) });
    expect(await source.list()).toEqual([]);
    expect(await source.check()).toMatchObject({ status: "skip", detail: expect.stringMatching(/^WARNING:/), fix: expect.stringContaining("0003_people.sql") });
  });

  it("people source: PostgREST's missing-table error is a warning too, a broken sign-in is a failure", async () => {
    const missing = supabasePeople({ url: "https://k", anonKey: "a", kaguos: { accessToken: async () => "t" }, fetch: async () => new Response('{"code":"PGRST205"}', { status: 400 }) });
    expect(await missing.check()).toMatchObject({ status: "skip" });
    const broken = supabasePeople({ url: "https://k", anonKey: "a", kaguos: { accessToken: async () => "t" }, fetch: async () => new Response("{}", { status: 401 }) });
    expect(await broken.check()).toMatchObject({ status: "fail" });
  });

  it("people doctor: an empty directory is a warning, not a failure", async () => {
    const source = supabasePeople({ url: "https://k", anonKey: "a", kaguos: { accessToken: async () => "t" }, fetch: async () => ok([]) });
    expect(await source.check()).toMatchObject({ status: "skip", detail: expect.stringMatching(/^WARNING: the people directory is empty/) });
  });

  it("people doctor: skipped without Kagu OS settings, ok with a filled directory", async () => {
    expect(await peopleCheck(undefined).run()).toMatchObject({ status: "skip" });
    expect(await peopleCheck(staticPeople(PEOPLE)).run()).toEqual({ status: "ok", detail: "4 people" });
  });

  it("people source: a row that fails the schema is skipped, and the good rows are kept", async () => {
    const source = supabasePeople({ url: "https://k", anonKey: "a", kaguos: { accessToken: async () => "t" }, fetch: async () => ok([{ id: "1", names: [] }, { id: "2", names: ["Parsa"] }]) });
    expect(names(await source.list())).toEqual(["Parsa"]);
  });
});
