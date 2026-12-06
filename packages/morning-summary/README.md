# Morning summary

**Wave:** 3 · **Done when:** the summary arrives each morning.

Each morning the assistant checks today's events, mail that needs Majed, open client items, open pull requests and unread WhatsApp, and writes a short summary. It lands as a conversation in the assistant, and a push says only "Your morning summary is ready in the assistant." The summary holds private mail and WhatsApp text, so none of it goes into the push.

## How it runs

The package has no tools. It adds one route to the live brain, `POST /v1/morning-summary/run`, owner only. The route asks the brain's own chat (as Majed, with the local token, thinking off) to write the summary, then sends the push through his own Kagu OS session. A launchd job calls the route every ten minutes; the route does something once a day.

No second brain process runs, so there is no second Kagu OS session and no second WhatsApp watcher.

## The one setting

In `.env.local`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `MORNING_SUMMARY_TIME` | `07:30` | When it should arrive, 24-hour, Istanbul time |
| `MORNING_SUMMARY_LATEST` | `11:00` | If the Mac wakes after this, today's summary is skipped instead of arriving stale |

A Mac that is asleep at 07:30 sends it on the first tick after it wakes. A failed run is not counted, so the next tick tries again until the latest time.

## Teams

Teams is parked. While there is no Teams sign-in, the summary does not mention Teams at all: no section and no error line. Once `teams_refresh_token` exists in the Keychain (after `pnpm --filter @assistant/tools-teams run login`), the next summary includes Teams posts and assignments by itself.

## Install

1. The brain must run as a launchd service (`apps/brain/launchd`), since the live brain writes the summary.
2. The brain must load this package. That is one line in `apps/brain/src/tool-packages.ts` and one dependency in `apps/brain/package.json`, which needs Majed's OK.
3. Copy `launchd/com.majed.assistant.morning-summary.plist` to `~/Library/LaunchAgents/` after replacing `REPO_PATH`, then `launchctl bootstrap` it (commands are in the file).
