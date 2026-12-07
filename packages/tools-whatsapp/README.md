# WhatsApp tools

Read-only over the WhatsApp desktop database (ChatStorage.sqlite), drafts with an Open in WhatsApp link, the all-chats watcher with my priority list. Never sends. All SQL in one file.

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** A priority message pushes to my phone within a minute; nothing is stored.

See docs/PLAN.md for the full spec.

## What is built

- `src/sql.ts`: every query against WhatsApp's `ChatStorage.sqlite`. A WhatsApp update that changes the layout is fixed here only; `pnpm doctor` ("whatsapp database") names the missing column.
- `src/reader.ts`: read-only reader (opens the file read-only, fresh handle per call, zod-checked rows).
- Tools: `whatsapp_unread`, `whatsapp_chat`, `whatsapp_search` (read, private, untrusted) and `whatsapp_draft` (draft: approving it only produces an Open in WhatsApp link; nothing is ever sent).
- Time window: the three read tools take `since` and `until`, which the brain fills in from words like "today". With a window, `whatsapp_unread` counts only unread messages sent inside it, so weeks-old unread messages never show up for "today"; without one it lists every unread chat, as before. Its answer repeats the window used. A reversed window is refused.
- `src/watcher.ts`: checks all chats for new incoming messages: at once when WhatsApp writes to its database files (file watching, about a second), and every 30 s as a safety net. It never selects message text. It keeps one number on disk (the last message id) and pushes only for priority senders. The push says "The message you were waiting for came": no name, number or text.
- `src/push.ts`: reads my own device tokens from Kagu OS with my own session (row-level security, no service role) and sends through Expo.
- `src/priority.ts`: the priority list, `whatsapp-priority.json` in the assistant data folder:
  `{ "contacts": [ { "name": "Leyla", "phone": "+90 555 111 0002" } ] }`

## Settings (read by name, from `.env.local`)

`KAGUOS_SUPABASE_URL` and `KAGUOS_SUPABASE_ANON_KEY` turn the watcher on. `WHATSAPP_WATCHER=off` turns it off. `WHATSAPP_DB_PATH` overrides the database location.

The watcher runs inside the brain service, so it only watches while the brain is up.
