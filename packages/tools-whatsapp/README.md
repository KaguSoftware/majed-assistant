# WhatsApp tools

Read-only over the WhatsApp desktop database (ChatStorage.sqlite), drafts with an Open in WhatsApp link, sends from WhatsApp desktop only after Majed approves (Round 2, item 4, off unless turned on), and the all-chats watcher with my priority list. All SQL in one file, all screen steps in one file.

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** A priority message pushes to my phone within a minute; nothing is stored.

See docs/PLAN.md for the full spec.

## What is built

- `src/sql.ts`: every query against WhatsApp's `ChatStorage.sqlite`. A WhatsApp update that changes the layout is fixed here only; `pnpm run doctor` ("whatsapp database") names the missing column.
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
- `src/ui.ts`: the TypeScript side of every screen step, behind the `WhatsAppUi` interface. The steps run in the WhatsApp send helper (`helpers/whatsapp-send`), a small Swift app that alone holds the Accessibility permission. `ui.ts` starts it with `open`, so macOS checks the helper's permission, not node's. It starts only an app whose bundle id is the helper's, so a `WHATSAPP_SEND_HELPER_PATH` pointing at another app stops the send. It hands the helper only a draft id and a one-time code, through a FIFO, so they never reach the disk. The helper's answer file only ever says ok or gives a fixed error. A WhatsApp update that changes the window is fixed in the helper's `main.swift` and here. Only the brain's package (`createToolPackage`) gets the real one; `createWhatsAppPackage` without `ui` and `steps` cannot send, and tests use `src/testing/fake-ui.ts`, which talks to a real endpoint the way the helper does.
- `src/send-steps.ts`: the send-step endpoint, on 127.0.0.1 at port 8790 (compiled into the helper). For each helper run, `send.ts` mints a code: 32 random bytes, held in memory only, compared in constant time. With it, the helper fetches that step's input and posts its result back. The endpoint answers only:
  - for a draft whose send is running right now (claimed and grant-checked);
  - with that step's own code, once to begin and once to report;
  - within 30 s of approval;
  - from loopback, and never from a web page;
  - while sending is on.

  A report must carry the second key the begin answer held. Every other request gets the same refusal, logged with a reason word only. It is the package's own small server, not a brain route: brain routes take the owner's sign-in and sit on the port the tunnel forwards. The brain holds the port from every start, with sending on or off, and takes it again at each doctor run and each send if it lost it. Only the brain service takes it: `apps/brain` sets `ASSISTANT_PROCESS=brain`, and `pnpm run doctor` never binds it, only reports who holds it. Before it acts, the helper checks that the process that accepted its connection serves the brain's API port and sits on the launcher chain under launchd's pid for `com.majed.assistant.brain` (node and sh only, at most 4 steps). `src/port-owner.ts` is the TypeScript twin of that decision, used by the "whatsapp send port" doctor line, which names the pid of anything else holding the port.
- Once press-send has begun, the database always decides. A send is called "Nothing was sent" only if the helper's own report (with its key) says it did not press, and no confirming row appears either; otherwise it is "may or may not have gone out".
- `pnpm --filter @assistant/tools-whatsapp send:check`: says whether WhatsApp is installed and open, whether the helper has its permission, and whether WhatsApp has a window. It cannot read the screen: that needs a send in progress.
- Time window: the three read tools take `since` and `until`, which the brain fills in from words like "today". With a window, `whatsapp_unread` counts only unread messages sent inside it, so weeks-old unread messages never show up for "today"; without one it lists every unread chat, as before. Its answer repeats the window used. A reversed window is refused.
- `src/watcher.ts`: checks all chats for new incoming messages: at once when WhatsApp writes to its database files (file watching, about a second), and every 30 s as a safety net. It never selects message text. It keeps one number on disk (the last message id) and pushes only for priority senders. The push says "The message you were waiting for came": no name, number or text.
- `src/push.ts`: reads my own device tokens from Kagu OS with my own session (row-level security, no service role) and sends through Expo.
- `src/priority.ts`: the priority list, `whatsapp-priority.json` in the assistant data folder:
  `{ "contacts": [ { "name": "Leyla", "phone": "+90 555 111 0002" } ] }`

## Settings (read by name, from `.env.local`)

`KAGUOS_SUPABASE_URL` and `KAGUOS_SUPABASE_ANON_KEY` turn the watcher on. `WHATSAPP_WATCHER=off` turns it off. `WHATSAPP_DB_PATH` overrides the database location. `WHATSAPP_SEND_ENABLED=on` turns sending on (anything else, or unset, is off). `WHATSAPP_SEND_MAX_DRAFT_AGE_MIN` (default 15) is how old a send draft may be when approved. `WHATSAPP_SEND_GROUPS=on` (with sending on) also lets `whatsapp_draft_send` send to a group: see "Groups" below. `WHATSAPP_SEND_HELPER_PATH` points at another build of the helper app (its bundle id must still be the helper's).

The watcher runs inside the brain service, so it only watches while the brain is up.

## Sending: what it needs

- `WHATSAPP_SEND_ENABLED=on`, and a brain restart.
- WhatsApp desktop installed, signed in and open.
- The send helper, built with `helpers/whatsapp-send/build.sh`, and the Accessibility permission for it alone: `WhatsAppSendHelper` in System Settings > Privacy & Security > Accessibility. Node needs no permission at all. If node (`/usr/local/bin/node`) is in that list from the earlier setup, remove it: that grant reached every program node runs.
- No Automation permission: nothing drives System Events any more.
- The helper is signed ad hoc, like the other helpers. After a rebuild, its old Accessibility entry stays listed and on, but no longer matches: remove `WhatsAppSendHelper` with the minus button, then add it again and switch it on. The doctor says this when the helper is not trusted. Building with `SIGN_IDENTITY` set to a code-signing identity keeps the permission.
- What this covers, plainly: the helper acts only for the brain launchd started, and that brain answers only for a send it is running after Majed's approval, with sending on. It does not stop a program running as Majed from doing most of what the brain can. Such a program can read `.env.local` and call the brain's approve API, or drive WhatsApp itself. It can also replace the brain's launchd service: by editing its plist, or with `launchctl bootout` followed by `launchctl submit -l com.majed.assistant.brain`.
- Turning sending off does not disarm the helper; switching `WhatsAppSendHelper` off in Accessibility does. That is the real safeguard while sends aren't being used.
- `pnpm run doctor` shows the helper's own permission, from any terminal or from the brain.
- Doctor lines: "whatsapp send" (on or off, and how to turn it on), "whatsapp send app", "whatsapp send permission" and "whatsapp send window" (a dry check that WhatsApp's window can be found). Missing pieces are warnings, since reading and drafting still work. With sending off, the last three skip without looking at WhatsApp at all.

## After a crash

If the brain dies between claiming a send and recording its outcome, the next start finds the record still "claimed" (`interruptedDrafts`, called once by the brain at start). It marks the record "interrupted" and the gateway marks the draft failed: "The brain stopped in the middle of this send. It may or may not have gone out: check the chat in WhatsApp". Majed sees it in the approvals inbox and in the next turn's note, like any failed draft. Nothing is resent and the helper is never started. A record that already has an outcome is left alone, and so is one claimed in the last 2 minutes: a second brain started while the launchd one is mid-send must not mark that live send failed. The next start picks it up.

## Groups (added 10 Dec, off unless `WHATSAPP_SEND_GROUPS=on`)

A group has no `whatsapp://send` link (that link takes a phone number only), and WhatsApp never shows a group's id on screen. So a group is opened through WhatsApp's own search, by its exact name:

- Drafting refuses a group when any other chat's name contains the group's name (`groupLookalikes` in `send.ts`), since the search would show both. The same check runs again at send time, before WhatsApp is touched.
- The helper types the exact name into the search field, needs exactly one result row whose text is exactly that name, opens it, and puts the approved text into the empty message field. Anything else stops it.
- The usual screen check and press-send then confirm the open chat's header is exactly the group's name (no number fallback, since a group has none) and the field holds exactly the approved text, before send is pressed once. The database confirms the row as for a person.
- The helper's search steps were written without a Mac to try them on; the first real group send is their first test. If WhatsApp's window differs, the send stops before pressing.
