# Brain

The agent loop on Qwen3 30B-A3B Instruct through Ollama, with the thinking 30B swapped in for sums, date math and free-slot questions (`QWEN_THINKING_MODEL`; Qwen3 8B as the backup: `QWEN_MODEL=qwen3:8b`), the "ask Claude" router, the headless Claude Code adapter, approvals and logs. Runs as a launchd service on Majed's Mac.

**Wave:** 0 · **Status:** API locked at version 1 on 2026-12-05.

## Run it

```sh
cp .env.example .env.local     # set BRAIN_LOCAL_TOKEN and the two KAGUOS_SUPABASE_ values
pnpm run login                 # signs in to Kagu OS as you; saves ASSISTANT_OWNER_USER_ID
pnpm run doctor                # one line per dependency; exits 1 if any fails
pnpm brain                     # http://127.0.0.1:8787
```

`pnpm run login` asks for your Kagu OS email and password in the terminal. The password goes to Supabase once and is never stored; only the session's refresh token is kept, in the macOS Keychain under `majed-assistant`. Run it again whenever doctor says the session is gone.

Use `pnpm run doctor`, not `pnpm doctor`: the short form is pnpm's own built-in command.

To try the whole path with the dummy tools, set `BRAIN_ENABLE_DUMMY_TOOLS=1` and:

```sh
TOKEN="Authorization: Bearer $BRAIN_LOCAL_TOKEN"
curl -N -H "$TOKEN" -H 'content-type: application/json' \
  -d '{"message":"ask Claude to add a dummy note: buy milk"}' http://127.0.0.1:8787/v1/chat
curl -H "$TOKEN" 'http://127.0.0.1:8787/v1/drafts?status=pending'
curl -H "$TOKEN" -H 'content-type: application/json' \
  -d '{"payloadHash":"<from the draft>"}' http://127.0.0.1:8787/v1/drafts/<id>/approve
```

To start everything at login (the brain, which then loads the model, the timers, Ollama, push-to-talk and the live conversation services), run `pnpm run autostart` once from the repo root. `--dry-run` shows what it would do; `--uninstall` removes it.

## The API

Every shape is a zod schema in `src/api.ts`. The Kagu OS panel builds on that file; changing it needs Majed's OK.

| Route | What it does |
| --- | --- |
| `GET /health` | Liveness. No auth, no details. |
| `POST /v1/chat` | One message in, a server-sent event stream out. |
| `GET /v1/conversations/:id` | The turns of one of the caller's conversations. |
| `POST /v1/turns/:id/feedback` | Thumbs up or down, with an optional note. |
| `POST /v1/turns/:id/spoken` | Live voice only: what was actually heard of a cut-off answer. Shortens the owner's latest turn to that prefix and marks it `interrupted` (see packages/voice-live/README.md). |
| `GET /v1/drafts?status=pending` | The approvals inbox. Owner only. |
| `GET /v1/drafts/:id` | One draft. Owner only. |
| `POST /v1/drafts/:id/approve` | Runs the draft. Needs its `payloadHash`. Owner only. |
| `POST /v1/drafts/:id/edit` | Replaces the payload; the draft stays pending. Owner only. |
| `POST /v1/drafts/:id/cancel` | Rejects the draft. Owner only. |
| `GET /v1/status` | Role, tools, today's Claude usage, the last doctor run, pending drafts. |

Every `/v1` route needs `Authorization: Bearer <token>`: a Kagu OS login token of an admin, or `BRAIN_LOCAL_TOKEN` on this Mac. The brain checks the Kagu OS token with Supabase and reads the caller's own `profiles.is_admin` as that user. Majed's user id makes the caller the `owner`; any other admin is `admin` and only gets tools marked for admins. With no way to tell who is calling, the brain refuses to start.

The chat stream sends one `turn.started`, then any number of `text.delta`, `tool.call` and `draft.created`, then exactly one `turn.finished` with the final answer, the model that wrote it and a `stopReason` (`answered`, `step_cap`, `claude_limit`, `error` or `interrupted`). `interrupted` means the caller went away mid-answer, as when Majed talks over a live voice answer; `answer` is then the text streamed before that, or "Stopped.". It is opt-in: only a client that sends `X-Assistant-Stop-Reasons: interrupted` gets it, on `/v1/chat` and `GET /v1/conversations/:id`; everyone else gets `error` and, for its own cut-off turns, "Stopped." as before. Replace streamed text with `turn.finished.answer`.

The brain speaks its own small event format, not the Vercel AI SDK's wire format. The Kagu OS server sits between the panel and the brain anyway, so it translates there, and the brain stays independent of AI SDK versions.

## Who answers

`src/router.ts`. Qwen answers unless the message starts with "ask Claude" or "tell Claude", or it is a coding task. Nothing else switches it. Qwen thinks for long messages and for any message with more than one question (`countQuestions`), so it answers all of them.

## Dates, context and "I don't know" (Round 2)

- **Time words** (`src/time-words.ts`): "today", "yesterday", "this week", "since Monday", "last year" and their Turkish and Arabic forms become exact windows in Europe/Istanbul before the model sees the message. "Today" is local midnight to the next midnight. Text Majed dictates ("Reply to Ali: I'll send it today", "tell her I've been busy lately") is content and is not read for dates or names.
- **Context packet** (`src/context-packet.ts`): after Majed's message, a note with the date and the week ahead, the worked-out windows, and, labelled as outside data, the people the message names (`src/people.ts`, from `assistant.people`, see `sql/0003_people.sql`) and his calendars and mail accounts (each package's `contextLines`). Both are cached and refreshed in the background. Another admin gets the date only.
- **Turn guard** (`src/turn-guard.ts`), run inside the gateway on every call from either model:
  - For a single ask with a single time word (weekday names and calendar dates count too) that has started and spans at most 62 days, every read with a window is kept inside it: a narrower window inside is kept, anything reaching outside or missing an end is pulled back. Several asks or several time words force nothing; the windows are only in the note. A vague "what's new?" gets the last 24 hours, or the time since Majed last asked, on message and mail listings only, never on a lookup of one person or chat.
  - It refuses a draft with `needs_clarification` only when the doubt is about that draft: a name that fits two people and is who the draft is for (only Majed's own words settle which one, never the model's lookups or guesses; a draft that names someone waits for the directory's first load after a restart), a vague date on a draft that sets a date or acts on an event by id, or, for drafts marked `changesExisting`, a lookup of that same chat or record that found nothing or several. A later lookup of that record clears a lookup doubt.
  - A colon starts dictated text only after a drafting verb and who it is for ("reply to Ali:", "tell Leyla:", "Leyla'ya yaz:"); the draft's own recipient is always checked against the directory, dictation or not.

## Limits, in code

- **Step cap:** 8 tool calls per message, for both models. Qwen's loop counts them (`src/qwen-loop.ts`); for Claude the MCP endpoint refuses the ninth, because Claude Code has no flag for it.
- **Daily Claude limit:** `CLAUDE_DAILY_MAX_RUNS` (50) and `CLAUDE_DAILY_MAX_USD` ($5) (`src/usage.ts`). When either is reached Claude is not started, and the answer says so. A run counts the moment it starts, and each run is capped at `CLAUDE_PER_RUN_MAX_USD` ($2) or what is left of the day, set aside until it ends, so two runs at once cannot pass either limit. The cost is Claude Code's own estimate; on a subscription it is not a bill.

## How Claude runs

`src/claude-code.ts` starts `claude -p` in an empty temporary folder with: only the assistant's MCP server (`--strict-mcp-config`), no user, project or local settings (`--setting-sources ""`), no slash commands, no session saved, permission prompts answered "no", and only the built-in tools named in `CLAUDE_BUILTIN_TOOLS` (default: `WebSearch`). So none of the MCP servers, plugins or permissions from Majed's own Claude Code sessions reach the assistant. The MCP endpoint is on its own loopback port (`BRAIN_MCP_PORT`), which the tunnel must never map, and accepts only a token minted for one run and revoked when it ends.

`WebFetch` is off by default on purpose: a run that can read private mail and also fetch any URL could be talked into leaking the mail through the URL.

Built-in tools such as `WebSearch` do not go through the gateway, so two things stand in for it:

- **The egress rule.** Each run gets a Claude Code `PreToolUse` hook (`src/egress-hook.mjs`) that asks the brain's `/egress` route before any built-in tool runs. In a conversation that has read private messages the brain says no, and the search never happens. Anything unexpected, such as the brain being unreachable, also blocks.
- **Taint.** When a search is allowed, the conversation is marked as having read outside text, so every later draft shows "web" on its approval card.

Set `CLAUDE_BUILTIN_TOOLS=` (empty) to give Claude only the assistant's own tools.

## Privacy and taint follow the conversation

Once any turn in a conversation reads a private tool (mail, WhatsApp, Teams), the whole conversation is private: later turns and every draft made in them send no text to Supabase, because the model still sees the earlier turns. In the same way, an outside source read in any turn (an email, a web page) is named on the approval card of every later draft in that conversation. Both are stored with the conversation in the local SQLite file, so they survive a restart.

## Logs and privacy

- `data/assistant.sqlite` (local, gitignored) holds everything in full: requests, answers, tool inputs and outputs, drafts, every edit and rejection, ratings, Claude usage.
- `assistant.log` in the Kagu OS Supabase project gets one row per event. `src/cloud-log.ts` is the privacy boundary: a row from a turn that touched private tools carries no text, a conversation that touched them stays private from then on, and tool inputs, tool outputs and draft payloads are never sent. Rows wait in a local outbox when Supabase is unreachable or not configured.
- `sql/0001_assistant_schema.sql` creates the schema and the table. It is applied to the KaguOs project as migration `20261205122753`.

## Tests

`pnpm test` runs everything with fakes: a scripted Ollama, a fake `claude` binary, a pretend Supabase, an in-memory SQLite. `pnpm test:safety` runs only the safety suites (`*.safety.test.ts`).
