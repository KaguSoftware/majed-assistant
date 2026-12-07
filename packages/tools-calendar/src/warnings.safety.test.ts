import { InMemoryDraftStore, ToolGateway, type ToolCallResult } from "@assistant/mcp-server";
import { fakeContext, fakeHost } from "@assistant/mcp-server/testing";
import { describe, expect, it } from "vitest";
import { event, fakeEventKit } from "./fake-eventkit.js";
import { createCalendarPackage, timingWarnings } from "./index.js";

// The clock is Saturday 2026-12-05 12:00 in Istanbul (09:00 UTC).
const host = fakeHost({ envVars: { ASSISTANT_TIMEZONE: "Europe/Istanbul" } });

const EVENTS = [
  event({ id: "old", title: "Team offsite", start: "2025-12-10T07:00:00Z", end: "2025-12-10T15:00:00Z" }),
  event({ id: "nov", title: "Haircut", start: "2026-11-20T09:00:00Z", end: "2026-11-20T10:00:00Z" }),
  event({ id: "tue", title: "Dentist", start: "2026-12-08T07:00:00Z", end: "2026-12-08T08:00:00Z" }),
  event({ id: "thu", title: "Gym", start: "2026-12-10T15:00:00Z", end: "2026-12-10T16:00:00Z" }),
  event({ id: "far", title: "Conference", start: "2028-03-01T07:00:00Z", end: "2028-03-01T15:00:00Z" }),
];
const ref = (id: string) => {
  const e = EVENTS.find((x) => x.id === id);
  if (!e) throw new Error(id);
  return `${e.id}|${e.start}`;
};

function setup() {
  const kit = fakeEventKit(EVENTS);
  const pkg = createCalendarPackage(host, { eventkit: kit.client });
  const gateway = new ToolGateway({ packages: [pkg], store: new InMemoryDraftStore(), now: () => host.now() });
  return { kit, pkg, gateway };
}

async function draftOf(gateway: ToolGateway, name: string, input: Record<string, unknown>) {
  const result = await gateway.call(name, input, fakeContext());
  if (!result.ok || result.kind !== "draft") throw new Error(`expected a draft: ${JSON.stringify(result)}`);
  return result.draft;
}

function titles(result: ToolCallResult): string[] {
  if (!result.ok || result.kind !== "read") throw new Error(JSON.stringify(result));
  return (result.output as { events: Array<{ title: string }> }).events.map((e) => e.title);
}

describe("calendar delete cards: date range and red warnings", () => {
  it("calendar_draft_delete_events: an event from last year is flagged in red on the card", async () => {
    const { gateway, kit } = setup();
    const pending = await draftOf(gateway, "calendar_draft_delete_events", { refs: [ref("old")] });
    expect(pending.preview.warnings).toEqual(['"Team offsite" (Wed 10 Dec 2025) is in the past: this is from last year.']);
    expect(pending.preview.body.split("\n\n").slice(0, 2)).toEqual([
      "Date: Wed 10 Dec 2025",
      'WARNING: "Team offsite" (Wed 10 Dec 2025) is in the past: this is from last year.',
    ]);
    expect(kit.removed).toEqual([]);
  });

  it("calendar_draft_delete_events: the card starts with the date range of all the events", async () => {
    const { gateway } = setup();
    const pending = await draftOf(gateway, "calendar_draft_delete_events", { refs: [ref("tue"), ref("thu")] });
    expect(pending.preview.body.startsWith("Dates: Tue 8 Dec 2026 to Thu 10 Dec 2026")).toBe(true);
    expect(pending.preview.warnings).toBeUndefined();
  });

  it("calendar_draft_delete_events: an event more than a year away is flagged, and a past one this year too", async () => {
    const { gateway } = setup();
    const pending = await draftOf(gateway, "calendar_draft_delete_events", { refs: [ref("far"), ref("nov"), ref("tue")] });
    expect(pending.preview.warnings).toEqual([
      '"Conference" (Wed 1 Mar 2028) is more than a year away.',
      '"Haircut" (Fri 20 Nov 2026) is in the past.',
    ]);
  });

  it("calendar_draft_update_event: moving an event into last year is flagged, and the card shows both dates", async () => {
    const { gateway } = setup();
    const pending = await draftOf(gateway, "calendar_draft_update_event", { ref: ref("tue"), start: "2025-12-08T10:00" });
    expect(pending.preview.warnings).toEqual(['"Dentist" (Mon 8 Dec 2025) is in the past: this is from last year.']);
    expect(pending.preview.body.startsWith("Dates: Mon 8 Dec 2025 to Tue 8 Dec 2026")).toBe(true);
  });

  it("calendar_draft_update_event: changing an event that is already over is flagged", async () => {
    const { gateway } = setup();
    const pending = await draftOf(gateway, "calendar_draft_update_event", { ref: ref("nov"), title: "Haircut (paid)" });
    expect(pending.preview.warnings).toEqual(['"Haircut" (Fri 20 Nov 2026) is in the past.']);
  });

  it("timingWarnings: a draft stored before warnings existed shows none instead of failing", () => {
    expect(timingWarnings([{ title: "x", start: "2020-01-01T00:00:00Z", end: "2020-01-01T01:00:00Z" }], undefined, "Europe/Istanbul")).toEqual([]);
  });

  it("calendar delete and update drafts: are marked as changing existing events", () => {
    const { pkg } = setup();
    for (const name of ["calendar_draft_delete_events", "calendar_draft_update_event"]) {
      const tool = pkg.tools.find((t) => t.name === name);
      expect(tool?.kind === "draft" && tool.changesExisting, name).toBe(true);
    }
    const create = pkg.tools.find((t) => t.name === "calendar_draft_event");
    expect(create?.kind === "draft" && create.changesExisting).toBeFalsy();
  });
});

describe("calendar_list_events: time window", () => {
  it("calendar_list_events: since and until from the brain win over the days the model wrote", async () => {
    const { gateway, kit } = setup();
    const result = await gateway.call(
      "calendar_list_events",
      { from: "2025-12-10", since: "2026-12-07T21:00:00.000Z", until: "2026-12-14T21:00:00.000Z" },
      fakeContext(),
    );
    expect(titles(result)).toEqual(["Dentist", "Gym"]);
    expect(kit.windows.at(-1)).toEqual({ from: "2026-12-07T21:00:00.000Z", to: "2026-12-14T21:00:00.000Z" });
    expect(result).toMatchObject({ output: { from: "2026-12-08", to: "2026-12-14" } });
  });

  it("calendar_list_events: with only since it reads to the end of that local day", async () => {
    const { gateway, kit } = setup();
    await gateway.call("calendar_list_events", { since: "2026-12-07T21:00:00.000Z" }, fakeContext());
    expect(kit.windows.at(-1)).toEqual({ from: "2026-12-07T21:00:00.000Z", to: "2026-12-08T21:00:00.000Z" });
  });

  it("calendar_list_events: with no day and no window it is today", async () => {
    const { gateway, kit } = setup();
    await gateway.call("calendar_list_events", {}, fakeContext());
    expect(kit.windows.at(-1)).toEqual({ from: "2026-12-04T21:00:00.000Z", to: "2026-12-05T21:00:00.000Z" });
  });

  it("calendar_list_events: a window longer than 62 days is refused, so a whole year is never listed at once", async () => {
    const { gateway } = setup();
    const result = await gateway.call("calendar_list_events", { since: "2025-01-01T00:00:00Z", until: "2026-01-01T00:00:00Z" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "tool_failed" } });
  });

  it("calendar_list_events: a reversed window is refused with invalid_input", async () => {
    const { gateway } = setup();
    const result = await gateway.call("calendar_list_events", { since: "2026-12-08T00:00:00Z", until: "2026-12-07T00:00:00Z" }, fakeContext());
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });

  it("calendar: names the calendars for the context packet", async () => {
    const { pkg } = setup();
    expect(await pkg.contextLines?.()).toEqual(["Calendars (Apple Calendar): Home (default), Kagu, Holidays (read-only)"]);
  });
});
