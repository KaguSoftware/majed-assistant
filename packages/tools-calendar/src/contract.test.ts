import { describeToolContract, fakeHost } from "@assistant/mcp-server/testing";
import { createCalendarPackage } from "./index.js";
import { event, fakeEventKit } from "./fake-eventkit.js";

const { client } = fakeEventKit([
  event({ title: "Standup", start: "2026-12-06T07:00:00Z", end: "2026-12-06T07:30:00Z" }),
]);

describeToolContract(() => createCalendarPackage(fakeHost(), { eventkit: client }), {
  samples: {
    calendar_list_events: { from: "tomorrow" },
    calendar_find_free_slots: { from: "tomorrow", durationMinutes: 30 },
    calendar_draft_event: { title: "Lunch with Parsa", start: "2026-12-08T13:00", durationMinutes: 60 },
    calendar_draft_delete_events: { refs: ["Standup|2026-12-06T07:00:00Z"] },
    calendar_draft_update_event: { ref: "Standup|2026-12-06T07:00:00Z", title: "Standup (moved)" },
  },
});
