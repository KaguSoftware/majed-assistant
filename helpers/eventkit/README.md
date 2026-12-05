# EventKit helper

A small Swift program that reads Apple Calendar and creates events through EventKit, called from Node by `packages/tools-calendar`. It covers every calendar on the Mac (all iCloud calendars, plus any other account in Calendar).

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** Lists tomorrow's events as JSON.

## Build and allow

```sh
helpers/eventkit/build.sh
helpers/eventkit/.build/release/eventkit-helper request-access
```

`build.sh` builds in release mode and signs the binary ad hoc. `request-access` shows the macOS calendar prompt once; choose Full Access. macOS ties the permission to the app that launches the helper, so if the brain runs under launchd, run `request-access` once from there too. `pnpm doctor` shows the state on its `calendar: eventkit` line.

## Commands

All output is JSON on stdout. Errors are `{"error": "..."}` on stderr with exit code 1. Dates are ISO 8601 instants; the Node side owns time zones.

| Command | Does |
| --- | --- |
| `status` | Permission state. Never prompts. |
| `request-access` | Asks macOS for full calendar access. |
| `calendars` | Every calendar: id, title, account, type, writable, default. |
| `events --from ISO --to ISO` | Events overlapping the window, sorted. Each has `busy`: false for free, declined or cancelled events. |
| `create` | Reads one event as JSON on stdin (`title`, `start`, `end`, `allDay`, optional `calendarId`, `location`, `notes`) and saves it. |

Set `EVENTKIT_HELPER_PATH` to use a binary somewhere else.
