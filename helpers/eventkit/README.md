# EventKit helper

A small Swift program that reads Apple Calendar and creates, changes and deletes events through EventKit, called from Node by `packages/tools-calendar`. It covers every calendar on the Mac (all iCloud calendars, plus any other account in Calendar).

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** Lists tomorrow's events as JSON.

## Build and allow

```sh
helpers/eventkit/build.sh
open -W -a "$PWD/helpers/eventkit/.build/EventKitHelper.app" --args request-access
```

`build.sh` builds the binary and wraps it in `.build/EventKitHelper.app`, signed ad hoc. The second command shows the macOS calendar prompt once; choose Full Access.

macOS gives the permission to the app only when it is started through LaunchServices (`open`), not when the bare binary is run from a shell, which stays "not determined". So `packages/tools-calendar` starts the app with `open -n -W`, passing input and output through a private temp folder, and the grant holds whether the caller is Terminal, launchd or Node. `open` cannot say when a short-lived app has finished, so the helper takes `--done FILE` and creates that file as its last act; Node waits for it. `pnpm run doctor` shows the state on its `calendar: eventkit` line.

**After every rebuild, allow again.** `build.sh` re-signs the app, and a changed ad-hoc signature makes macOS forget the permission. Run the `request-access` command above once more.

## Commands

All output is JSON on stdout. Errors are `{"error": "..."}` on stderr with exit code 1. Dates are ISO 8601 instants; the Node side owns time zones.

| Command | Does |
| --- | --- |
| `status` | Permission state. Never prompts. |
| `request-access` | Asks macOS for full calendar access. |
| `calendars` | Every calendar: id, title, account, type, writable, default. |
| `events --from ISO --to ISO` | Events overlapping the window, sorted. Each has `busy` (false for free, declined or cancelled events) and `recurring`. An event is named by `id` plus `start`, since a repeating event shares one id. |
| `create` | Reads one event as JSON on stdin (`title`, `start`, `end`, `allDay`, optional `calendarId`, `location`, `notes`) and saves it. |
| `update` | Reads `{id, occurrenceStart}` plus only the fields that change (`title`, `start`, `end`, `allDay`, `location`, `notes`; an empty location or notes clears it) and saves that one occurrence. |
| `delete` | Reads `{events: [{id, start}]}` and deletes those occurrences, all or none. |

Set `EVENTKIT_HELPER_PATH` to use a different app or binary. A path ending in `.app` is started with `open`; anything else is run directly (which only works if the caller itself has calendar access).

When testing by hand, use the app: `open -W -a "$PWD/helpers/eventkit/.build/EventKitHelper.app" --stdout /tmp/out.json --args calendars`.
