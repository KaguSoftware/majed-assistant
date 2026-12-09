import { describe, expect, it } from "vitest";
import { asksWhatsNew, otherDateMentions, resolveTimeWords, splitDictation, weekAhead, whatsNewWindow } from "./time-words.js";

// Monday 7 December 2026, 08:00 in Istanbul (UTC+3).
const NOW = new Date("2026-12-07T05:00:00.000Z");
const one = (text: string, now = NOW) => {
  const { windows } = resolveTimeWords(text, now);
  expect(windows, text).toHaveLength(1);
  return windows[0] && { since: windows[0].since, until: windows[0].until };
};

describe("time words: resolved by the brain in Europe/Istanbul", () => {
  it("time words: today is local midnight to the next midnight, not UTC", () => {
    expect(one("what messages did I get today?")).toEqual({ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" });
  });

  it("time words: yesterday and tomorrow are whole local days", () => {
    expect(one("what did Parsa say yesterday")).toEqual({ since: "2026-12-05T21:00:00.000Z", until: "2026-12-06T21:00:00.000Z" });
    expect(one("what's on tomorrow")).toEqual({ since: "2026-12-07T21:00:00.000Z", until: "2026-12-08T21:00:00.000Z" });
  });

  it("time words: this morning is midnight to noon today", () => {
    expect(one("any mail this morning?")).toEqual({ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T09:00:00.000Z" });
  });

  it("time words: this week, last week and next week run Monday to Monday", () => {
    expect(one("this week")).toEqual({ since: "2026-12-06T21:00:00.000Z", until: "2026-12-13T21:00:00.000Z" });
    expect(one("last week")).toEqual({ since: "2026-11-29T21:00:00.000Z", until: "2026-12-06T21:00:00.000Z" });
    expect(one("next week")).toEqual({ since: "2026-12-13T21:00:00.000Z", until: "2026-12-20T21:00:00.000Z" });
  });

  it("time words: this week on a Sunday still starts on the Monday before", () => {
    expect(one("this week", new Date("2026-12-13T12:00:00.000Z"))).toEqual({ since: "2026-12-06T21:00:00.000Z", until: "2026-12-13T21:00:00.000Z" });
  });

  it("time words: since Monday runs from that Monday's midnight until now", () => {
    const wednesday = new Date("2026-12-09T10:00:00.000Z");
    expect(one("what came in since Monday?", wednesday)).toEqual({ since: "2026-12-06T21:00:00.000Z", until: "2026-12-09T10:00:00.000Z" });
  });

  it("time words: since monday said on a Monday means since this morning's midnight", () => {
    expect(one("since monday")).toEqual({ since: "2026-12-06T21:00:00.000Z", until: NOW.toISOString() });
  });

  it("time words: last year is the whole previous calendar year", () => {
    expect(one("delete my events from last year")).toEqual({ since: "2024-12-31T21:00:00.000Z", until: "2025-12-31T21:00:00.000Z" });
  });

  it("time words: the last 3 days and the past 24 hours count back from now", () => {
    expect(one("mail from the last 3 days")).toEqual({ since: "2026-12-04T05:00:00.000Z", until: NOW.toISOString() });
    expect(one("anything in the past 24 hours")).toEqual({ since: "2026-12-06T05:00:00.000Z", until: NOW.toISOString() });
  });

  it("time words: Turkish and Arabic words for today and yesterday", () => {
    expect(one("Bugün kim yazdı?")).toEqual({ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" });
    expect(one("ماذا وصلني اليوم؟")).toEqual({ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" });
    expect(one("dün ne oldu")).toEqual({ since: "2026-12-05T21:00:00.000Z", until: "2026-12-06T21:00:00.000Z" });
  });

  it("time words: two different time words give two windows, in the order written", () => {
    const { windows } = resolveTimeWords("what did I get yesterday and what's on tomorrow?", NOW);
    expect(windows.map((w) => w.phrase)).toEqual(["yesterday", "tomorrow"]);
  });

  it("time words: the same window said twice is listed once", () => {
    expect(resolveTimeWords("today, anything today?", NOW).windows).toHaveLength(1);
  });

  it("time words: since yesterday is not also read as yesterday", () => {
    const { windows } = resolveTimeWords("anything since yesterday", NOW);
    expect(windows).toEqual([{ phrase: "since yesterday", since: "2026-12-05T21:00:00.000Z", until: NOW.toISOString() }]);
  });

  it("time words: 'since this morning' runs from midnight until now, not until noon", () => {
    const afternoon = new Date("2026-12-09T12:00:00.000Z"); // Wednesday 15:00 in Istanbul
    expect(one("any WhatsApp messages since this morning?", afternoon)).toEqual({ since: "2026-12-08T21:00:00.000Z", until: afternoon.toISOString() });
  });

  it("time words: 'since last week' and 'since last month' run until now, so this week is not left out", () => {
    const wednesday = new Date("2026-12-09T12:00:00.000Z");
    expect(one("anything from clients since last week?", wednesday)).toEqual({ since: "2026-11-29T21:00:00.000Z", until: wednesday.toISOString() });
    expect(one("since last month", wednesday)).toEqual({ since: "2026-10-31T21:00:00.000Z", until: wednesday.toISOString() });
  });

  it("time words: 'in the last week' and 'the past week' count back seven days from now", () => {
    const wednesday = new Date("2026-12-09T12:00:00.000Z");
    expect(one("what did I miss in the last week?", wednesday)).toEqual({ since: "2026-12-02T12:00:00.000Z", until: wednesday.toISOString() });
    expect(one("mail from the past week", wednesday)).toEqual({ since: "2026-12-02T12:00:00.000Z", until: wednesday.toISOString() });
    expect(one("anything over the past day", wednesday)).toEqual({ since: "2026-12-08T12:00:00.000Z", until: wednesday.toISOString() });
  });

  it("time words: Turkish bugünkü, dünkü and yarınki are today, yesterday and tomorrow", () => {
    expect(one("bugünkü mesajlar")).toEqual({ since: "2026-12-06T21:00:00.000Z", until: "2026-12-07T21:00:00.000Z" });
    expect(one("dünkü toplantı")).toEqual({ since: "2026-12-05T21:00:00.000Z", until: "2026-12-06T21:00:00.000Z" });
    expect(one("yarınki toplantılar")).toEqual({ since: "2026-12-07T21:00:00.000Z", until: "2026-12-08T21:00:00.000Z" });
  });

  it("time words: a word that only contains a time word is not one", () => {
    expect(resolveTimeWords("todays-list and yesterdays", NOW).windows).toEqual([]);
  });

  it("time words: vague phrases like 'the other day' are flagged as unclear, not guessed", () => {
    expect(resolveTimeWords("move the thing I had the other day", NOW)).toEqual({ windows: [], unclear: ["the other day"] });
    expect(resolveTimeWords("what did Kemal send recently", NOW).unclear).toEqual(["recently"]);
  });
});

describe("other date mentions", () => {
  it("dates: a dotted clock time is a time, not a calendar date", () => {
    expect(otherDateMentions("anything from Ali at 10.30 today?")).toBe(0);
    expect(otherDateMentions("10.30'da bugün toplantı var mı?")).toBe(0);
    expect(otherDateMentions("saat 9.15 bugün")).toBe(0);
  });

  it("dates: a valid day and month, or a year, is a calendar date", () => {
    expect(otherDateMentions("what did Parsa send on 3.12")).toBe(1);
    expect(otherDateMentions("ماذا أرسل يوم 3.12")).toBe(1);
    expect(otherDateMentions("the invoice from 3/12/2026")).toBe(1);
    expect(otherDateMentions("on 31.13")).toBe(0);
  });

  it("dates: version and room numbers are not dates; a dotted date needs a date word before it or a year", () => {
    expect(otherDateMentions("anything today about version 2.1?")).toBe(0);
    expect(otherDateMentions("today, room 4.12")).toBe(0);
    expect(otherDateMentions("at 10.30")).toBe(0);
    expect(otherDateMentions("on 3.12")).toBe(1);
    expect(otherDateMentions("the invoice of 3.12.2026")).toBe(1);
    expect(otherDateMentions("due 3/12")).toBe(1);
  });

  it("guard window: 'anything from Ali at 10.30 today?' keeps today's window", () => {
    expect(resolveTimeWords("anything from Ali at 10.30 today?", NOW).windows).toHaveLength(1);
    expect(otherDateMentions("anything from Ali at 10.30 today?")).toBe(0);
  });
});

describe("dictated text", () => {
  it("dictation: what comes after 'Reply to X:' is the reply, not part of the request", () => {
    expect(splitDictation("Reply to Ali's email: I'll send it today")).toEqual({ instruction: "Reply to Ali's email", dictated: "I'll send it today" });
    // "Note:" alone is how Majed starts a request, not text for someone else.
    expect(splitDictation("Note: call the bank tomorrow").dictated).toBe("");
  });

  it("dictation: 'tell him', 'saying' and 'let her know' start dictated text", () => {
    expect(splitDictation("tell Parsa I'll be late today")).toEqual({ instruction: "tell Parsa", dictated: "I'll be late today" });
    expect(splitDictation("message Leyla saying I've been busy lately").dictated).toBe("I've been busy lately");
    expect(splitDictation("let Kemal know the slides are done").dictated).toBe("the slides are done");
  });

  it("dictation: with two replies in one message, each 'reply to X' is part of the request and only the texts are dictated", () => {
    expect(splitDictation("Reply to Kemal: see you Sunday. And reply to Nora: ok")).toEqual({
      instruction: "Reply to Kemal. And reply to Nora",
      dictated: "see you Sunday. ok",
    });
  });

  it("dictation: clock times, 'tell me' and 'what did he say' are not dictation", () => {
    expect(splitDictation("what's on at 10:30 today?").dictated).toBe("");
    expect(splitDictation("tell me what's new today").dictated).toBe("");
    expect(splitDictation("what did Parsa say yesterday?").dictated).toBe("");
  });
});

describe("time words: what's new and the week ahead", () => {
  it("what's new: spots vague catch-up questions and nothing else", () => {
    for (const text of ["What's new?", "anything new on whatsapp", "catch me up", "any messages?", "Ne var ne yok?"]) expect(asksWhatsNew(text), text).toBe(true);
    for (const text of ["what is on Thursday?", "reply to Parsa"]) expect(asksWhatsNew(text), text).toBe(false);
  });

  it("what's new: a question about one person is not a vague catch-up", () => {
    for (const text of ["any messages from Parsa?", "what's new with the Kagu proposal?", "new messages from Omar"]) expect(asksWhatsNew(text), text).toBe(false);
    expect(asksWhatsNew("Morning. Anything new?")).toBe(true);
  });

  it("what's new: covers the last 24 hours when Majed has not asked recently", () => {
    expect(whatsNewWindow(NOW, undefined)).toMatchObject({ since: "2026-12-06T05:00:00.000Z", until: NOW.toISOString() });
    expect(whatsNewWindow(NOW, "2026-12-01T05:00:00.000Z").since).toBe("2026-12-06T05:00:00.000Z");
  });

  it("what's new: covers only the time since he last asked when that is shorter", () => {
    expect(whatsNewWindow(NOW, "2026-12-07T03:00:00.000Z").since).toBe("2026-12-07T03:00:00.000Z");
  });

  it("week ahead: names the next seven days with their dates", () => {
    expect(weekAhead(NOW)).toBe(
      "Tuesday 8 December 2026; Wednesday 9 December 2026; Thursday 10 December 2026; Friday 11 December 2026; Saturday 12 December 2026; Sunday 13 December 2026; Monday 14 December 2026",
    );
  });
});
