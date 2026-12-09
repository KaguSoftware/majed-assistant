import { defineDraftTool, defineReadTool, InMemoryDraftStore, TimeWindowShape, ToolGateway, type ToolCallResult, type ToolPackage } from "@assistant/mcp-server";
import { fakeContext } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildTurnContext } from "./context-packet.js";
import type { Person } from "./people.js";
import { splitDictation } from "./time-words.js";
import { judgeRead } from "./turn-guard.js";

// Monday 7 December 2026, 08:00 in Istanbul.
const NOW = new Date("2026-12-07T05:00:00.000Z");
const PEOPLE: Person[] = [
  { id: "1", names: ["Kemal Aydin", "Kemal"], whatsapp: "Kemal" },
  { id: "2", names: ["Kemal Yilmaz", "Kemal"], whatsapp: "Kemal Yilmaz" },
  { id: "3", names: ["Leyla Demir", "Leyla"], relation: "girlfriend", whatsapp: "Leyla", emails: ["leyla@example.com"] },
  { id: "4", names: ["Can Aksoy", "Can"] },
  { id: "5", names: ["Can Ozturk", "Can"] },
];

/**
 * A pretend world shaped like the real tools: a private chat package (an unread listing, a search by person, a
 * chat lookup, a reply), a calendar (a list by day or window, an update by ref, a create) and notes.
 */
function world() {
  const reads: Array<{ tool: string; input: unknown }> = [];
  const nobody = new Set(["burak", "zeynep"]);
  const window = { ...TimeWindowShape };
  const record = (tool: string) => (input: unknown) => void reads.push({ tool, input });
  const chat: ToolPackage = {
    name: "chat",
    tools: [
      defineReadTool({
        name: "chat_unread", description: "Lists unread fixture chats, for tests.", audience: "owner", privacy: "private", untrusted: true, egress: false,
        input: z.object({ ...window }), output: z.object({ chats: z.array(z.string()) }),
        run: async (input) => (record("chat_unread")(input), { chats: ["Omar"] }),
      }),
      defineReadTool({
        name: "chat_search", description: "Searches fixture messages, for tests.", audience: "owner", privacy: "private", untrusted: true, egress: false,
        input: z.object({ person: z.string().optional(), ...window }), output: z.object({ messages: z.array(z.string()) }),
        run: async (input) => (record("chat_search")(input), { messages: input.person && nobody.has(input.person.toLowerCase()) ? [] : ["hi"] }),
      }),
      defineReadTool({
        name: "chat_read", description: "Reads one fixture chat, for tests.", audience: "owner", privacy: "private", untrusted: true, egress: false,
        input: z.object({ chat: z.string(), ...window }),
        output: z.object({ chat: z.object({ name: z.string() }).nullable(), candidates: z.array(z.string()), messages: z.array(z.string()) }),
        run: async (input) => {
          record("chat_read")(input);
          const term = input.chat.toLowerCase();
          if (term === "kemal") return { chat: null, candidates: ["Kemal", "Kemal Yilmaz"], messages: [] };
          if (nobody.has(term)) return { chat: null, candidates: [], messages: [] };
          return { chat: { name: input.chat }, candidates: [], messages: ["hello"] };
        },
      }),
      defineDraftTool({
        name: "chat_reply", description: "Replies in a fixture chat, for tests.", audience: "owner", privacy: "private", changesExisting: true,
        input: z.object({ chat: z.string(), text: z.string() }), payload: z.object({ chat: z.string(), text: z.string() }), result: z.object({ ok: z.boolean() }),
        prepare: async (i) => i, preview: (p) => ({ title: `Reply to ${p.chat}`, body: p.text }), execute: async () => ({ ok: true }),
      }),
    ],
  };
  let events: Array<{ ref: string; title: string; calendar?: string }> = [];
  const cal: ToolPackage = {
    name: "cal",
    tools: [
      defineReadTool({
        name: "cal_list", description: "Lists fixture events, for tests.", audience: "owner", privacy: "standard", untrusted: true, egress: false,
        input: z.object({ from: z.string().optional(), to: z.string().optional(), ...window }), output: z.object({ events: z.array(z.object({ ref: z.string(), title: z.string(), calendar: z.string().optional() })) }),
        run: async (input) => (record("cal_list")(input), { events }),
      }),
      defineDraftTool({
        name: "cal_update", description: "Changes a fixture event, for tests.", audience: "owner", privacy: "standard", changesExisting: true,
        input: z.object({ ref: z.string(), calendar: z.string().optional(), start: z.string().optional() }),
        payload: z.object({ ref: z.string(), calendar: z.string().optional(), start: z.string().optional() }),
        result: z.object({ ok: z.boolean() }),
        prepare: async (i) => i, preview: (p) => ({ title: `Change ${p.ref}`, body: p.ref }), execute: async () => ({ ok: true }),
      }),
      defineDraftTool({
        name: "cal_create", description: "Adds a fixture event, for tests.", audience: "owner", privacy: "standard",
        input: z.object({ title: z.string(), start: z.string() }), payload: z.object({ title: z.string(), start: z.string() }), result: z.object({ ok: z.boolean() }),
        prepare: async (i) => i, preview: (p) => ({ title: p.title, body: p.start }), execute: async () => ({ ok: true }),
      }),
    ],
  };
  const notes: ToolPackage = {
    name: "notes",
    tools: [
      defineDraftTool({
        name: "notes_add", description: "Adds a fixture note, for tests.", audience: "owner", privacy: "standard",
        input: z.object({ text: z.string() }), payload: z.object({ text: z.string() }), result: z.object({ ok: z.boolean() }),
        prepare: async (i) => i, preview: (p) => ({ title: "Note", body: p.text }), execute: async () => ({ ok: true }),
      }),
    ],
  };
  const mail: ToolPackage = {
    name: "mail",
    tools: [
      defineDraftTool({
        name: "mail_reply", description: "Replies to a fixture mail thread, for tests.", audience: "owner", privacy: "private", changesExisting: true,
        input: z.object({ threadId: z.string(), body: z.string() }), payload: z.object({ threadId: z.string(), body: z.string() }), result: z.object({ ok: z.boolean() }),
        prepare: async (i) => i, preview: (p) => ({ title: "Reply", body: p.body }), execute: async () => ({ ok: true }),
      }),
      defineDraftTool({
        name: "mail_send", description: "Sends a new fixture mail, for tests.", audience: "owner", privacy: "private",
        input: z.object({ to: z.string(), body: z.string() }), payload: z.object({ to: z.string(), body: z.string() }), result: z.object({ ok: z.boolean() }),
        prepare: async (i) => i, preview: (p) => ({ title: `Mail to ${p.to}`, body: p.body }), execute: async () => ({ ok: true }),
      }),
    ],
  };
  const store = new InMemoryDraftStore();
  const gateway = new ToolGateway({ packages: [chat, cal, notes, mail], store });
  return { gateway, store, reads, setEvents: (e: typeof events) => void (events = e) };
}

function turn(message: string, people: Person[] = PEOPLE, lastWhatsNewAt?: string) {
  const t = world();
  const context = buildTurnContext({ message, now: NOW, people, accountLines: ["Calendars (Apple Calendar): Home (default)"], lastWhatsNewAt });
  const ctx = fakeContext();
  t.gateway.turnState(ctx.turnId).guard = context.guard;
  const call = (name: string, input: unknown) => t.gateway.call(name, input, ctx);
  const inputOf = (tool: string) => t.reads.filter((r) => r.tool === tool).map((r) => r.input);
  return { ...t, context, call, inputOf };
}
const refused = { ok: false, error: { code: "needs_clarification" } };
const drafted = { ok: true, kind: "draft" };

describe("safety: the gate holds where the request really is unclear", () => {
  it("guard: a reply to a name that fits two people is refused, and nothing reaches the draft store", async () => {
    const t = turn("Reply to Kemal: see you Sunday");
    expect(await t.call("chat_reply", { chat: "Kemal", text: "see you Sunday" })).toMatchObject(refused);
    expect(await t.store.list()).toEqual([]);
  });

  it("guard: the model picking one Kemal itself is still refused: only Majed can say which", async () => {
    const t = turn("Reply to Kemal: see you Sunday");
    expect(await t.call("chat_reply", { chat: "Kemal Aydin", text: "see you Sunday" })).toMatchObject(refused);
    expect(await t.call("chat_reply", { chat: "Kemal Yilmaz", text: "see you Sunday" })).toMatchObject(refused);
  });

  it("guard: a model lookup that finds one Kemal does not settle it either", async () => {
    const t = turn("Reply to Kemal: see you Sunday");
    await t.call("chat_read", { chat: "Kemal Yilmaz" });
    expect(await t.call("chat_reply", { chat: "Kemal", text: "see you Sunday" })).toMatchObject(refused);
  });

  it("guard: Majed's follow-up naming Kemal Aydin clears it, and so does his full name in the first place", async () => {
    expect(await turn("Kemal Aydin").call("chat_reply", { chat: "Kemal Aydin", text: "see you Sunday" })).toMatchObject(drafted);
    expect(await turn("Reply to Kemal Aydin: see you Sunday").call("chat_reply", { chat: "Kemal", text: "see you Sunday" })).toMatchObject(drafted);
  });

  it("guard: the doubt about Kemal does not block a reply to someone else", async () => {
    const t = turn("Reply to Kemal: see you Sunday. And reply to Nora Fischer: ok");
    expect(await t.call("chat_reply", { chat: "Nora Fischer", text: "ok" })).toMatchObject(drafted);
    const u = turn("Anything from Kemal? And reply to Nora: ok");
    expect(await u.call("chat_reply", { chat: "Nora", text: "ok" })).toMatchObject(drafted);
  });

  it("guard: words from the dictated text are not 'someone else': 'Sunday' and 'see you' as recipients are refused", async () => {
    const t = turn("Reply to Kemal: see you Sunday");
    expect(await t.call("chat_reply", { chat: "Sunday", text: "see you Sunday" })).toMatchObject(refused);
    expect(await t.call("chat_reply", { chat: "see you", text: "see you Sunday" })).toMatchObject(refused);
  });

  it("guard: a recipient sharing a word with one of the Kemals ('Aydin abi') is refused", async () => {
    const t = turn("Reply to Kemal: Aydin abi, see you Sunday");
    expect(await t.call("chat_reply", { chat: "Aydin abi", text: "see you Sunday" })).toMatchObject(refused);
  });

  it("guard: a reply to the chat id of the Kemal the model looked up is refused while Majed has not said which", async () => {
    const t = turn("Reply to Kemal: see you Sunday");
    await t.call("chat_read", { chat: "Kemal Yilmaz" });
    expect(await t.call("chat_reply", { chat: "905551110019@s.whatsapp.net", text: "see you Sunday" })).toMatchObject(refused);
  });

  it("guard: a mail reply by thread id is refused while 'Kemal' is unsettled", async () => {
    const t = turn("Reply to Kemal's email: ok");
    expect(await t.call("mail_reply", { threadId: "18c2f0a9b7e4d123", body: "ok" })).toMatchObject(refused);
  });

  it("guard: an address the directory maps to the other, named person is allowed; one that maps to a Kemal is refused", async () => {
    const people: Person[] = [
      ...PEOPLE.map((p) => (p.id === "1" ? { ...p, emails: ["kemal.aydin@example.com"] } : p)),
      { id: "6", names: ["Nora Fischer"], emails: ["nora@example.com"] },
    ];
    const t = turn("Anything from Kemal? And email Nora Fischer: ok", people);
    expect(await t.call("mail_send", { to: "nora@example.com", body: "ok" })).toMatchObject(drafted);
    expect(await t.call("mail_send", { to: "kemal.aydin@example.com", body: "ok" })).toMatchObject(refused);
  });

  it("guard: with no ambiguous name in the message, a draft to someone not in the directory is untouched", async () => {
    const t = turn("email zeynep@example.com: ok");
    expect(await t.call("mail_send", { to: "zeynep@example.com", body: "ok" })).toMatchObject(drafted);
  });

  it("guard: a draft for a name two people share is refused even when Majed's message never named them", async () => {
    const t = turn("reply to the last chat: ok");
    expect(await t.call("chat_reply", { chat: "Kemal", text: "ok" })).toMatchObject(refused);
  });

  it("guard: a vague date for the event being changed is refused", async () => {
    const t = turn("move the thing I had the other day to Friday");
    expect(await t.call("cal_update", { ref: "ev-1|2026-12-04T10:00:00Z", start: "2026-12-11T10:00" })).toMatchObject(refused);
  });

  it("guard: a lookup for the draft's own chat that found nothing stops the reply", async () => {
    const t = turn("Reply to Zeynep: thanks, got it");
    await t.call("chat_read", { chat: "Zeynep" });
    expect(await t.call("chat_reply", { chat: "Zeynep", text: "thanks, got it" })).toMatchObject(refused);
  });

  it("guard: a lookup for the draft's own chat with several candidates stops the reply", async () => {
    const t = turn("answer him");
    await t.call("chat_read", { chat: "kemal" });
    expect(await t.call("chat_reply", { chat: "kemal", text: "ok" })).toMatchObject(refused);
  });

  it("guard: an event list that came back empty stops an update by ref that no lookup showed", async () => {
    const t = turn("move my dentist appointment to 3pm");
    await t.call("cal_list", { from: "today" });
    expect(await t.call("cal_update", { ref: "made-up|2026-12-07T10:00:00Z", start: "2026-12-07T15:00" })).toMatchObject(refused);
  });

  it("guard: a made-up ref is not let through because another argument, like the calendar name, appeared in an earlier listing", async () => {
    const t = turn("move my dentist appointment to 3pm");
    t.setEvents([{ ref: "standup|2026-12-11T05:30:00Z", title: "Standup", calendar: "Home" }]);
    await t.call("cal_list", { from: "friday" });
    t.setEvents([]);
    await t.call("cal_list", { from: "today" });
    expect(await t.call("cal_update", { ref: "made-up|2026-12-07T10:00:00Z", calendar: "Home", start: "2026-12-07T15:00" })).toMatchObject(refused);
  });
});

describe("guard: doubts stay on what they are about", () => {
  it("guard: 'lately' inside text Majed dictates is not a vague date", async () => {
    const t = turn("Reply to Leyla: I've been busy lately");
    expect(t.context.doubts).toEqual([]);
    expect(await t.call("chat_reply", { chat: "Leyla", text: "I've been busy lately" })).toMatchObject(drafted);
  });

  it("guard: 'Can you' is a question, not one of the two people called Can", async () => {
    const t = turn("Can you add a note: buy milk");
    expect(t.context.doubts).toEqual([]);
    expect(await t.call("notes_add", { text: "buy milk" })).toMatchObject(drafted);
  });

  it("guard: two people called Can still need asking when one of them is who the reply is for", async () => {
    const t = turn("reply to Can: on my way");
    expect(await t.call("chat_reply", { chat: "Can", text: "on my way" })).toMatchObject(refused);
  });

  it("guard: a name that fits two people but is not who the action is for blocks nothing", async () => {
    const t = turn("Add a note that Kemal finished the slides");
    expect(t.context.doubts).toEqual([]);
    expect(await t.call("notes_add", { text: "Kemal finished the slides" })).toMatchObject(drafted);
  });

  it("guard: an empty search for Burak does not block the reply to Nora in the same message", async () => {
    const t = turn("Anything from Burak? And reply to Nora: ok");
    await t.call("chat_search", { person: "Burak" });
    expect(await t.call("chat_reply", { chat: "Nora", text: "ok" })).toMatchObject(drafted);
  });

  it("guard: a later successful lookup for the same chat clears an earlier empty one", async () => {
    const t = turn("reply to Nora Fischer: ok");
    await t.call("chat_search", { person: "zeynep" });
    await t.call("chat_read", { chat: "Nora" });
    expect(await t.call("chat_reply", { chat: "Nora", text: "ok" })).toMatchObject(drafted);
  });

  it("guard: an update by a ref an earlier list showed is fine even after a later empty list", async () => {
    const t = turn("move the standup to 9");
    t.setEvents([{ ref: "standup|2026-12-11T05:30:00Z", title: "Standup" }]);
    await t.call("cal_list", { from: "friday" });
    t.setEvents([]);
    await t.call("cal_list", { from: "saturday" });
    expect(await t.call("cal_update", { ref: "standup|2026-12-11T05:30:00Z", start: "2026-12-11T09:00" })).toMatchObject(drafted);
  });

  it("guard: a vague date does not block a draft that sets no date", async () => {
    const t = turn("what did Kemal send recently? add a note: call the bank");
    expect(await t.call("notes_add", { text: "call the bank" })).toMatchObject(drafted);
  });

  it("guard: an empty read does not block making something new", async () => {
    const t = turn("add lunch on Friday at 1");
    await t.call("cal_list", { from: "friday" });
    expect(await t.call("cal_create", { title: "Lunch", start: "2026-12-11T13:00" })).toMatchObject(drafted);
  });
});

describe("guard: the time window, filled in only where the model gave none", () => {
  it("guard: today's window goes on a read the model gave no dates", async () => {
    const t = turn("what messages did I get today?");
    await t.call("chat_unread", {});
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }]);
  });

  it("guard: the window goes on even when the model sends no arguments at all", async () => {
    const t = turn("anything yesterday?");
    await t.call("chat_unread", undefined);
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-05T21:00:00.000Z", until: "2026-12-06T21:00:00.000Z" }]);
  });

  it("guard: the model's dates in its training year are replaced, so old unread messages never show up for today", async () => {
    const t = turn("what messages did I get today?");
    await t.call("chat_unread", { since: "2024-12-07T00:00:00Z" });
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }]);
  });

  it("guard: 'What did Parsa say on 3 December? Anything new today?' keeps the 3 December search", async () => {
    const t = turn("What did Parsa say on 3 December? Anything new today?");
    await t.call("chat_search", { person: "Parsa", since: "2026-12-03T00:00:00+03:00", until: "2026-12-04T00:00:00+03:00" });
    await t.call("chat_unread", {});
    expect(t.inputOf("chat_search")).toEqual([{ person: "Parsa", since: "2026-12-03T00:00:00+03:00", until: "2026-12-04T00:00:00+03:00" }]);
    expect(t.context.note).toContain('- "today": since 2026-12-06T21:00:00.000Z');
  });

  it("guard: 'Move my Thursday dentist appointment to today' lists Thursday, not today, and the update goes through", async () => {
    const t = turn("Move my Thursday dentist appointment to today");
    t.setEvents([{ ref: "dentist|2026-12-10T07:00:00Z", title: "Dentist" }]);
    await t.call("cal_list", { from: "thursday" });
    expect(t.inputOf("cal_list")).toEqual([{ from: "thursday" }]);
    expect(await t.call("cal_update", { ref: "dentist|2026-12-10T07:00:00Z", start: "2026-12-07T10:00" })).toMatchObject(drafted);
  });

  it("guard: 'Reply to Ali's email: I'll send it today' does not force the search to today", async () => {
    const t = turn("Reply to Ali's email: I'll send it today");
    expect(t.context.window).toBeUndefined();
    await t.call("chat_search", { person: "Ali" });
    expect(t.inputOf("chat_search")).toEqual([{ person: "Ali" }]);
  });

  it("guard: 'last year' on the calendar is never forced, so the model can ask for a stretch the tool allows", async () => {
    const t = turn("delete my events from last year");
    await t.call("cal_list", {});
    await t.call("cal_list", { since: "2025-12-01T00:00:00+03:00", until: "2026-01-01T00:00:00+03:00" });
    expect(t.inputOf("cal_list")).toEqual([{}, { since: "2025-12-01T00:00:00+03:00", until: "2026-01-01T00:00:00+03:00" }]);
  });

  it("guard: a future window is left to the model, so reading a chat before replying still works", async () => {
    const t = turn("tell Leyla Demir I'll see her tomorrow");
    await t.call("chat_read", { chat: "Leyla" });
    expect(t.inputOf("chat_read")).toEqual([{ chat: "Leyla" }]);
  });
});

describe("guard: a colon only starts dictated text after a drafting verb and its target", () => {
  it("guard: 'Hey: did Kemal write today?' keeps today's window on the unread listing", async () => {
    const t = turn("Hey: did Kemal write today?");
    await t.call("chat_unread", {});
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }]);
  });

  it("guard: 'Quick one: who is free today?' keeps the today window", () => {
    expect(turn("Quick one: who is free today?").context.window).toEqual({ phrase: "today", since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" });
  });

  it("guard: 'Please reply: Kemal, see you Sunday' still asks which Kemal", async () => {
    const t = turn("Please reply: Kemal, see you Sunday");
    expect(await t.call("chat_reply", { chat: "Kemal", text: "see you Sunday" })).toMatchObject(refused);
  });

  it("guard: 'Move this: the meeting from the other day to Friday' still asks which day", async () => {
    const t = turn("Move this: the meeting from the other day to Friday");
    expect(await t.call("cal_update", { ref: "ev-1|2026-12-04T10:00:00Z", start: "2026-12-11T10:00" })).toMatchObject(refused);
  });

  it("guard: 'Note: delete the dentist appointment from the other day' still asks which day", async () => {
    const t = turn("Note: delete the dentist appointment from the other day");
    expect(await t.call("cal_update", { ref: "dentist|2026-12-03T10:00:00Z" })).toMatchObject(refused);
  });

  it("dictation: 'reply to X:', 'tell X:', 'message X:' and 'write to X:' start dictated text, a bare colon does not", () => {
    expect(splitDictation("Hey: did Kemal write today?").dictated).toBe("");
    expect(splitDictation("Please reply: Kemal, see you Sunday").dictated).toBe("");
    for (const text of ["reply to Leyla: busy lately", "tell Leyla: busy lately", "message Leyla: busy lately", "write to Leyla: busy lately", "Leyla'ya yaz: busy lately"]) {
      expect(splitDictation(text).dictated, text).toBe("busy lately");
    }
  });
});

describe("guard: one ask with one time word keeps every read inside that window", () => {
  it("guard: 'anything from Ali at 10.30 today?' still keeps the unread listing to today", async () => {
    const t = turn("anything from Ali at 10.30 today?");
    await t.call("chat_unread", {});
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }]);
  });

  it("guard: for 'today', a since a month back is pulled up to midnight, so 20 November messages are not counted", async () => {
    const t = turn("what messages did I get today?");
    await t.call("chat_unread", { since: "2026-11-07T00:00:00+03:00" });
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }]);
  });

  it("guard: for 'today', an until alone gets today's since, so it never means every unread message", async () => {
    const t = turn("what messages did I get today?");
    await t.call("chat_unread", { until: "2026-12-07T21:00:00.000Z" });
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }]);
  });

  it("guard: a narrower window inside today is kept, and the missing end is filled", async () => {
    const t = turn("any mail today?");
    await t.call("chat_unread", { since: "2026-12-07T03:00:00.000Z" });
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-07T03:00:00.000Z", until: "2026-12-07T21:00:00.000Z" }]);
  });
});

describe("guard: the 'what's new' default window", () => {
  it("guard: a vague 'what's new?' puts the last 24 hours on the unread listing", async () => {
    const t = turn("what's new?");
    await t.call("chat_unread", {});
    expect(t.inputOf("chat_unread")).toEqual([{ since: "2026-12-06T05:00:00.000Z", until: NOW.toISOString() }]);
    expect(t.context.note).toContain("Say that window in your answer.");
  });

  it("guard: 'any messages from Parsa?' ten minutes after the last question puts no window on the person lookup", async () => {
    const t = turn("any messages from Parsa?", PEOPLE, "2026-12-07T04:50:00.000Z");
    await t.call("chat_search", { person: "Parsa" });
    await t.call("chat_read", { chat: "Parsa" });
    expect(t.inputOf("chat_search")).toEqual([{ person: "Parsa" }]);
    expect(t.inputOf("chat_read")).toEqual([{ chat: "Parsa" }]);
  });

  it("guard: even after a vague 'what's new?', a lookup of one chat gets no default window", async () => {
    const t = turn("what's new?");
    await t.call("chat_read", { chat: "Parsa" });
    expect(t.inputOf("chat_read")).toEqual([{ chat: "Parsa" }]);
  });

  it("guard: a message with no time word and no 'what's new' puts no window on anything", async () => {
    const t = turn("What's unread on WhatsApp?");
    await t.call("chat_unread", {});
    expect(t.inputOf("chat_unread")).toEqual([{}]);
  });
});

describe("context packet", () => {
  it("context packet: has the date and the week ahead, and the people and accounts labelled as outside data", () => {
    const { context } = turn("did my girlfriend write today?");
    expect(context.note.startsWith("[Note from the assistant's clock, not written by the user. Right now it is Monday, 7 December 2026, 08:00 in Europe/Istanbul.")).toBe(true);
    expect(context.note).toContain("The week ahead: Tuesday 8 December 2026;");
    expect(context.note).toMatch(/<<<UNTRUSTED_DATA source="directory"[^\n]*\n[\s\S]*- Leyla Demir \(also Leyla\); Majed's girlfriend; WhatsApp chat: Leyla; email: leyla@example.com[\s\S]*Calendars \(Apple Calendar\): Home \(default\)[\s\S]*<<<END_UNTRUSTED_DATA/);
    expect(context.note.slice(0, -1)).not.toContain("]");
    expect(context.note.endsWith("]")).toBe(true);
  });

  it("context packet: says what is unclear so the model can ask straight away", () => {
    expect(turn("message Kemal").context.note).toContain("Unclear, so ask Majed which one he means before drafting anything about it:");
  });
});

describe("judgeRead", () => {
  const read = (output: unknown): ToolCallResult => ({ ok: true, kind: "read", tool: "x_y", output, privacy: "standard", untrusted: false });
  it("judgeRead: empty lists are nothing, a found chat with no messages is something", () => {
    expect(judgeRead(read({ timeZone: "Europe/Istanbul", events: [], truncated: false }))).toBe("empty");
    expect(judgeRead(read({ chat: { name: "Parsa" }, candidates: [], messages: [] }))).toBe("found");
    expect(judgeRead(read({ chat: null, candidates: [{ name: "a" }, { name: "b" }], messages: [] }))).toBe("ambiguous");
    expect(judgeRead({ ok: false, tool: "x_y", error: { code: "tool_failed", message: "no" } })).toBe("empty");
  });
});
