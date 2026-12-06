import { InMemoryDraftStore, ToolGateway } from "@assistant/mcp-server";
import { fakeContext, fakeHost } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { event, fakeEventKit } from "./fake-eventkit.js";
import { createCalendarPackage } from "./index.js";

// 2026-12-05 09:00Z is Saturday. The diary is in Istanbul (UTC+3), so "tomorrow" is Sunday 6 Dec local.
const host = fakeHost({ envVars: { ASSISTANT_TIMEZONE: "Europe/Istanbul" } });

const EVENTS = [
  event({ title: "Late on Saturday", start: "2026-12-05T20:00:00Z", end: "2026-12-05T20:30:00Z" }), // 23:00 Sat local
  event({ title: "Standup", start: "2026-12-06T06:30:00Z", end: "2026-12-06T07:00:00Z", location: "Zoom" }), // 09:30 local
  event({ title: "Lecture", start: "2026-12-06T08:00:00Z", end: "2026-12-06T10:00:00Z", calendar: "Kagu" }), // 11:00 to 13:00
  event({ title: "Dentist", start: "2026-12-06T12:00:00Z", end: "2026-12-06T13:00:00Z", busy: false }), // marked free
  event({ title: "Birthday", start: "2026-12-05T21:00:00Z", end: "2026-12-06T20:59:59Z", allDay: true }),
  event({ title: "Early on Monday", start: "2026-12-06T21:30:00Z", end: "2026-12-06T22:00:00Z" }), // 00:30 Mon local
];

function setup() {
  const kit = fakeEventKit(EVENTS);
  const gateway = new ToolGateway({
    packages: [createCalendarPackage(host, { eventkit: kit.client })],
    store: new InMemoryDraftStore(),
    now: () => host.now(),
  });
  return { kit, gateway };
}

describe("calendar tools: reading the diary", () => {
  it("calendar_list_events: tomorrow is Sunday's events in local time, nothing from Saturday night or Monday", async () => {
    const { gateway } = setup();
    const result = await gateway.call("calendar_list_events", { from: "tomorrow" }, fakeContext());
    if (!result.ok || result.kind !== "read") throw new Error("expected output");
    const out = result.output as { from: string; events: Array<{ title: string; start: string; end: string }> };
    expect(out.from).toBe("2026-12-06");
    expect(out.events.map((e) => [e.title, e.start, e.end])).toEqual([
      ["Standup", "2026-12-06T09:30", "2026-12-06T10:00"],
      ["Lecture", "2026-12-06T11:00", "2026-12-06T13:00"],
      ["Dentist", "2026-12-06T15:00", "2026-12-06T16:00"],
      ["Birthday", "2026-12-06", "2026-12-06"],
    ]);
  });

  it("calendar_list_events: every event carries a ref (id and start) and whether it repeats", async () => {
    const { gateway } = setup();
    const result = await gateway.call("calendar_list_events", { from: "tomorrow" }, fakeContext());
    if (!result.ok || result.kind !== "read") throw new Error("expected output");
    const first = (result.output as { events: Array<{ ref: string; recurring: boolean }> }).events[0];
    expect(first).toMatchObject({ ref: "Standup|2026-12-06T06:30:00Z", recurring: false });
  });

  it("calendar_list_events: asks EventKit for exactly the local day's window", async () => {
    const { gateway, kit } = setup();
    await gateway.call("calendar_list_events", { from: "tomorrow" }, fakeContext());
    expect(kit.windows).toEqual([{ from: "2026-12-05T21:00:00.000Z", to: "2026-12-06T21:00:00.000Z" }]);
  });

  it("calendar_list_events: the calendar filter keeps only that calendar", async () => {
    const { gateway } = setup();
    const result = await gateway.call("calendar_list_events", { from: "2026-12-06", calendar: "kagu" }, fakeContext());
    if (!result.ok || result.kind !== "read") throw new Error("expected output");
    expect((result.output as { events: Array<{ title: string }> }).events.map((e) => e.title)).toEqual(["Lecture"]);
  });

  it("calendar_list_events: a bad day is refused with a message the model can act on", async () => {
    const { gateway } = setup();
    const result = await gateway.call("calendar_list_events", { from: "whenever" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed" } });
    expect(JSON.stringify(result)).toContain("Use today, tomorrow");
  });

  it("calendar_find_free_slots: skips busy events, ignores all-day and free ones", async () => {
    const { gateway } = setup();
    const result = await gateway.call(
      "calendar_find_free_slots",
      { from: "2026-12-06", durationMinutes: 60, dayStart: "09:00", dayEnd: "17:00" },
      fakeContext(),
    );
    if (!result.ok || result.kind !== "read") throw new Error("expected output");
    const slots = (result.output as { slots: Array<{ start: string; end: string }> }).slots;
    expect(slots.map((s) => [s.start.slice(11), s.end.slice(11)])).toEqual([
      ["10:00", "11:00"],
      ["13:00", "17:00"],
    ]);
  });
});
