# WhatsApp tools

Read-only over the WhatsApp desktop database (ChatStorage.sqlite), drafts with an Open in WhatsApp link, sends from WhatsApp desktop only after Majed approves (Round 2, item 4, off unless turned on), and the all-chats watcher with my priority list. All SQL in one file, all screen steps in one file.

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** A priority message pushes to my phone within a minute; nothing is stored.

See docs/PLAN.md for the full spec.

## What is built

- `src/sql.ts`: every query against WhatsApp's `ChatStorage.sqlite`. A WhatsApp update that changes the layout is fixed here only; `pnpm doctor` ("whatsapp database") names the missing column.
- `src/reader.ts`: read-only reader (opens the file read-only, fresh handle per call, zod-checked rows).
- Tools: `whatsapp_unread`, `whatsapp_chat`, `whatsapp_search` (read, private, untrusted), `whatsapp_draft` (draft: approving it only produces an Open in WhatsApp link) and, only with `WHATSAPP_SEND_ENABLED=on`, `whatsapp_draft_send` (draft: approving it sends that exact message once, see below).
- `whatsapp_draft_send` takes the chat's exact name (case and accents ignored) or its chat id. A name that is only part of a chat's name is refused with the candidates, so Majed picks. Groups are refused, and so are chats stored under a privacy id (`@lid`), since neither has a `whatsapp://send` link. The card shows the chat, the number, the exact text and when the draft expires.
- `src/send.ts`: runs one approved `whatsapp_draft_send` draft:
  1. Sending is on; the grant is the gateway's, from Majed, for this exact payload, under a minute old; the draft was under 15 minutes old when approved (`WHATSAPP_SEND_MAX_DRAFT_AGE_MIN`).
  2. It claims the draft id in `whatsapp-sends/` in the data folder (ids and outcomes only, never text), so a draft can never send twice.
  3. Accessibility permission, WhatsApp running, the chat in the database under the name on the card, and nothing already typed in WhatsApp's message field (it never types over or sends what is there).
  4. It opens the chat and waits (by the clock) for the screen check: the field in WhatsApp's front window holds exactly the approved text, the conversation pane's one heading (or the window title) is WhatsApp's own name for that number, the pane has one send button, and the pane does not also hold the chat list or search results (a search field, a "Chats" heading, or more than one list).
  5. Send must be pressed within 30 s of approval, and not after a cancel. The press step re-checks the field and the exact header, and checks the deadline again right before it presses.
  6. It confirms a new outgoing row with the exact text in the database within 10 s.

  Any failure stops with what happened, and nothing is retried. If pressing failed partway, it checks the database: a confirming row means sent, otherwise "may or may not have gone out". After a stop that came after opening the chat, the report says the text may still be in WhatsApp's field. Errors never quote the number or the text.
- `src/ui.ts`: every screen step, behind the `WhatsAppUi` interface: `open -b net.whatsapp.WhatsApp whatsapp://send?phone=…&text=…`, then JavaScript for Automation scripts through `osascript` and System Events: one reads the front window (title, the focused field and its text, and the headings and send buttons in the pane around that field), one presses that pane's send button after re-checking. A WhatsApp update that changes the window is fixed here: the labels, the roles and the scripts. Error -1743 means the Automation permission (control of System Events) is missing; -1719 means Accessibility. Only the brain's package (`createToolPackage`) gets the real one; `createWhatsAppPackage` without `ui` cannot send, and tests use `src/testing/fake-ui.ts`.
- `pnpm --filter @assistant/tools-whatsapp send:check`: prints what the screen steps see in WhatsApp right now. It opens, types and presses nothing.
- Time window: the three read tools take `since` and `until`, which the brain fills in from words like "today". With a window, `whatsapp_unread` counts only unread messages sent inside it, so weeks-old unread messages never show up for "today"; without one it lists every unread chat, as before. Its answer repeats the window used. A reversed window is refused.
- `src/watcher.ts`: checks all chats for new incoming messages: at once when WhatsApp writes to its database files (file watching, about a second), and every 30 s as a safety net. It never selects message text. It keeps one number on disk (the last message id) and pushes only for priority senders. The push says "The message you were waiting for came": no name, number or text.
- `src/push.ts`: reads my own device tokens from Kagu OS with my own session (row-level security, no service role) and sends through Expo.
- `src/priority.ts`: the priority list, `whatsapp-priority.json` in the assistant data folder:
  `{ "contacts": [ { "name": "Leyla", "phone": "+90 555 111 0002" } ] }`

## Settings (read by name, from `.env.local`)

`KAGUOS_SUPABASE_URL` and `KAGUOS_SUPABASE_ANON_KEY` turn the watcher on. `WHATSAPP_WATCHER=off` turns it off. `WHATSAPP_DB_PATH` overrides the database location. `WHATSAPP_SEND_ENABLED=on` turns sending on (anything else, or unset, is off). `WHATSAPP_SEND_MAX_DRAFT_AGE_MIN` (default 15) is how old a send draft may be when approved.

The watcher runs inside the brain service, so it only watches while the brain is up.

## Sending: what it needs

- `WHATSAPP_SEND_ENABLED=on`, and a brain restart.
- WhatsApp desktop installed, signed in and open.
- The Accessibility permission for the brain's process: the `node` binary the brain runs on (`/usr/local/bin/node` on Majed's Mac), in System Settings > Privacy & Security > Accessibility. This is broad: it covers every program that binary runs, including Majed's other node LaunchAgents and the programs the brain starts (Claude Code runs, test runs in other repos), and any of them could then press buttons in any app without the approval gateway. A small dedicated helper that holds the permission alone is proposed, not built.
- The Automation permission for that process to control System Events, which macOS asks for on the first screen step.
- `pnpm doctor` names the process it checked: run from a terminal, it speaks for that terminal, so the brain's own status line is the one that counts.
- Doctor lines: "whatsapp send" (on or off, and how to turn it on), "whatsapp send app", "whatsapp send permission" and "whatsapp send window" (a dry check that WhatsApp's window can be found). Missing pieces are warnings, since reading and drafting still work. With sending off, the last three skip without looking at WhatsApp at all.

## Known gap

A crash between claiming a draft and finishing it leaves its ledger entry at "claimed" and the draft at "approved" in the brain's store; it is never retried, but nothing marks it failed either. A start-up sweep in the brain would fix that; it is not built (a brain change, waiting on Majed).
