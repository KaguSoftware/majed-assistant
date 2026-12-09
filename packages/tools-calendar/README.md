# Calendar tools

Read Majed's Apple Calendar (every iCloud calendar) and draft new events, through the Swift helper in `helpers/eventkit`.

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** "What's on tomorrow?" is right, and an approved reply sends (the reply half is in `packages/tools-gmail`).

| Tool | Kind | Does |
| --- | --- | --- |
| `calendar_list_events` | Read | Events from the start of one day to the end of another, in Majed's local time. Days are `today`, `tomorrow`, a weekday name, or `YYYY-MM-DD`, so the model never does date arithmetic. Each event has a `ref` for the delete and update tools. It also takes `since` and `until`, which the brain fills in from words like "this week" and which win over the days. Output is `untrusted` (invite titles and notes). |
| `calendar_find_free_slots` | Read | Free stretches of at least N minutes inside daily hours (default 09:00 to 18:00). Busy events block time; all-day, free and declined events do not. Today starts from the next five minutes. |
| `calendar_draft_event` | Draft | A new event, shown on the approval card; the helper creates it only after approval. Times are local `YYYY-MM-DDTHH:mm`; all-day events use dates. Read-only calendars (Holidays, subscriptions) are refused. |
| `calendar_draft_delete_events` | Draft | Deletes up to 20 events in one approval, all or none. The model passes each event's `ref` from `calendar_list_events` (its id plus its start, since a repeating event shares one id). Only that occurrence is deleted, never the series. Read-only calendars are refused. The card starts with the date range, and any event already over or more than a year away is listed in `preview.warnings` (shown in red) and as a WARNING line. Update cards do the same. |
| `calendar_draft_update_event` | Draft | Changes one event's title, time, location or notes. The draft holds only what changes, so long notes are never cut short; the card shows was → now. A new start keeps the event's length. Only that occurrence changes. |

## Setup

Build the helper and allow calendar access once (see `helpers/eventkit/README.md`), then check `pnpm run doctor` for the `calendar: eventkit` line.

The time zone is the Mac's. Set `ASSISTANT_TIMEZONE` (an IANA name such as `Asia/Beirut`) to override it. `EVENTKIT_HELPER_PATH` points at a different helper app or binary.

## Tests

`pnpm --filter @assistant/tools-calendar test`, with `test:safety` for the safety tests alone. They use an in-memory EventKit (`src/fake-eventkit.ts`); no live calendar is read.
