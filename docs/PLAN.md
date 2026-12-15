# Personal AI Assistant: Build Plan

December 5, 2026

## Goal

One assistant that handles all of my work in one place: calendar and email, my notes and projects, and Kagu client work. It reads, plans and drafts on its own, and it asks me before anything leaves my hands.

What it should do on day one of real use:

- **Calendar:** answer "what's on Thursday?", find free slots, draft events for my approval
- **Email:** summarise unread mail, draft replies in my voice, flag what needs me today
- **Notes and projects:** answer from my notes, BAU coursework and repos, such as "what did we decide for the SmartFil proposal?"
- **Kagu work:** status of client projects, open GitHub issues, help drafting proposals

It is also my learning project: it uses every part of the AI engineering course, from RAG and agents to a fine-tuned local model.

## How it fits together

Four parts: a brain that routes each request to Claude or a local model, memory in Supabase, tools for calendar, mail, Teams, WhatsApp, Kagu OS and GitHub, and an eval set that checks every change.

```mermaid
flowchart TB
  me["Me, in Kagu OS<br/>(web + app, admins only)"] --> brain
  brain["Brain: agent loop<br/>launchd service on my Mac"]
  brain --> router{"Qwen, unless<br/>'ask Claude' or a task"}
  router --> qwen["Qwen3 30B-A3B (Ollama)"]
  router --> claude["Claude Code, headless"]
  brain --> mcp["Local MCP server: all tools"]
  qwen --> mcp
  claude --> mcp
  mcp --> read["Read tools: calendar, Gmail, Teams,<br/>WhatsApp, Kagu OS, GitHub, notes, web"]
  mcp --> write["Write tools: drafts only"]
  write -->|"approve or cancel"| me
  brain --> db[("Supabase, assistant schema<br/>bge-m3 vectors + full-text, RRF k=60")]
```

All tools live in one local MCP server on my Mac: a small Node program built with the free, open-source MCP SDK. The Qwen agent loop and Claude Code both connect to it, so they share the same tools and the same approval gate. Read tools run freely; write tools only return a draft, which acts after I approve it.

**Who answers.** The local Qwen3 30B-A3B answers everything by default (since 9 Dec, before the evals; the 8B is the backup; see Round 2, item 6). Claude only steps in in two cases:

1. **I say so.** A request that starts with "ask Claude" or "tell Claude" goes to Claude, by text or by voice. Nothing else switches it, so no guessing about when to escalate.
2. **Coding tasks.** Anything sent as a task in a repo always runs on Claude Code automatically, without my having to say "ask Claude".

To keep Qwen from making things up: when the search over my notes finds nothing relevant, it says it doesn't have that, and suggests "ask Claude" instead of guessing. Every answer shows which model wrote it. Qwen3's thinking mode is off for quick lookups and on only for longer asks, so simple answers come back fast.

## Tech stack

Everything builds on tools I already use at Kagu, so the new learning is the AI parts, not the plumbing.

| Layer | Choice | Why |
| --- | --- | --- |
| App and chat UI | A panel inside Kagu OS (website on Vercel and the mobile app), Vercel AI SDK; the brain runs as a launchd service on my Mac | My main stack; the AI SDK streams the chat from the brain. Kagu OS's server calls the brain through Tailscale Funnel and a small gate on my Mac that checks a secret key, and forwards my login, so the phone app never meets an extra login screen |
| Strong model, on request | Claude through Claude Code in headless mode (claude -p) on my own subscription, the same way youtube-majed's worker does it; an API key only as a fallback | Hard reasoning, planning, long drafts. Personal use only. It shares usage limits with my own Claude Code sessions, and I check Anthropic's current terms before building on it |
| Default model, local | Qwen3 8B through Ollama (qwen3:8b, 4-bit by default, about 5 GB; about 6 GB with context), later with my own LoRA. Backup: Llama 3.1 8B. Since 9 Dec the default is Qwen3 30B-A3B (about 18 GB, loaded only while in use) and the 8B is its backup; see Round 2, item 6 | Strong at tool calling and structured output, handles English, Turkish and Arabic, and leaves plenty of my 36 GB free for Claude Code agents running at the same time |
| Database and memory | The existing Kagu OS Supabase project, in an assistant schema: Postgres + pgvector, full-text search | Same hybrid search pattern as TouchPadel |
| Embeddings | bge-m3 in Ollama, running locally, 1024 dimensions | Open source from BAAI, multilingual (English, Arabic, Turkish) and free; my notes never leave my Mac. Same 1024-dimension column as TouchPadel's embed.ts |
| Calendar and email | Apple Calendar through EventKit, via a small Swift helper; Gmail API (OAuth) for mail | The assistant runs on my Mac, where my iCloud calendars already are; EventKit reads and creates events after one permission prompt |
| Code and projects | GitHub API across my repos and KaguSoftware | Issues, PRs, project status |
| Background jobs | launchd timers on my Mac | Re-index notes, morning summary, the WhatsApp watcher. Cloud cron can't reach EventKit, the WhatsApp database or Ollama |
| Fine-tuning | mlx-lm on my M3 Pro (36 GB) | LoRA training locally, as in lesson 12 |

The local model runs on my Mac while I'm working. For always-on use later, it moves to a managed host such as Together AI or a rented GPU running vLLM.

EventKit only works on the Mac itself. If the assistant moves off my Mac later, the calendar switches to CalDAV, which talks to iCloud directly with an app-specific password.

## Kagu OS tools

The assistant reads and edits Kagu OS, our internal Next.js + Supabase system, by signing in as me. It never uses the service role key, so Supabase row-level security lets it see and change exactly what my own account can, nothing more.

On top of that, a server-side allowlist names the tables and columns each tool may touch, like TouchPadel's clean.ts.

| Tool | Kind | Kagu OS tables |
| --- | --- | --- |
| kaguos\_projects: list projects with client and status | Read | projects, clients, client\_projects |
| kaguos\_project\_detail: milestones, payment plan, invoice status, links | Read | project\_milestones, project\_payment\_plans, project\_payment\_installments, project\_invoices, project\_links |
| kaguos\_debug\_tasks: open bugs per project | Read | debug\_tasks, debug\_task\_notes |
| kaguos\_sprints: current sprint goals and progress | Read | sprints, sprint\_goals, sprint\_goal\_progress |
| kaguos\_reminders: what's due | Read | reminders |
| kaguos\_search: find anything in notes, ideas and messages | Read | comms\_notes, ideas, pinboard\_notes, messages (indexed into my RAG) |
| create\_debug\_task, add\_debug\_task\_note, set\_debug\_task\_status | Write, needs approval | debug\_tasks, debug\_task\_notes |
| create\_reminder, add\_comms\_note, add\_pinboard\_note | Write, needs approval | reminders, comms\_notes, pinboard\_notes |
| set\_milestone\_status | Write, needs approval | project\_milestones |

Off limits to every tool: project\_secrets, contracts, transactions, payment edits, memberships, and deleting any row. Changes to those stay manual in Kagu OS. Profiles are read-only and narrow (approved 10 Dec): a team member's id, name and kind, so create\_debug\_task can assign a task to a teammate by name; nothing else is read and nothing is written. Second approved use (15 Dec): a read, as me, of `id` and `full_name` only, to put teammates' names in the dictation vocabulary.

My Kagu OS session's refresh token is stored in the macOS Keychain, never in the database or in a prompt.

## Web search

Qwen never goes online by itself. Two tools in the MCP server give it the web:

- **web\_search:** a self-hosted SearXNG on my Mac, which is free and has no API key. A free-tier search API such as Brave or Tavily is the backup; check their current limits first.
- **web\_fetch:** reads a page and hands its text to Qwen, wrapped as untrusted data like any outside text.

Answers built from the web cite their links. For real research I say "ask Claude", since Claude Code has web search built in on my subscription. Perplexity's Sonar API also works, but it's paid per use, so it stays out for now.

## Microsoft Teams tools

For BAU, the assistant connects to Teams through the Microsoft Graph API, signed in with my university Microsoft account (delegated OAuth, so it sees only what I can see).

| Tool | Kind | What it does |
| --- | --- | --- |
| teams\_activity: new messages and mentions in my class teams and chats | Read | "Did the professor post anything today?" |
| teams\_assignments: assignments and due dates across my classes | Read | Feeds the morning summary and deadline reminders |
| teams\_files: course files shared in class channels | Read | Indexed into my notes RAG, so I can ask about lecture material |
| teams\_draft\_message: reply in a chat or channel | Write, needs approval | Never posts without my OK |

Built path (6 Dec): `teams_assignments` reads the assignment events Teams already puts in my BAU calendar, since `EduAssignments.*` needs admin approval. `teams_activity` reads chats, and channel posts only if BAU approves `ChannelMessage.Read.All`; otherwise it reads Teams' missed-activity mail and says coverage is partial. Details in `packages/tools-teams/README.md`.

University accounts are run by BAU's IT, and they can block outside apps from reading Teams data until an admin approves it. If sign-in asks for admin approval, the fallback is to forward Teams notification emails to Gmail and read those, and to add assignment deadlines to Apple Calendar.

## WhatsApp tools

The assistant reads WhatsApp, and it sends only after I approve. It sends from my own number by driving the WhatsApp desktop app on my Mac, never through an unofficial library or a linked device (Round 2, item 4). Or it drafts a reply and I press send myself.

How reading works: the WhatsApp desktop app on my Mac keeps its messages in a local SQLite database (ChatStorage.sqlite, under \~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/). The assistant opens that file read-only. It never logs in to WhatsApp or links as a device, so there is no unofficial client and no risk of a ban for breaking WhatsApp's terms.

| Tool | Kind | What it does |
| --- | --- | --- |
| whatsapp\_unread: chats with new messages since I last looked | Read | "Anything from clients on WhatsApp today?" |
| whatsapp\_chat: recent messages in one chat or group | Read | Context before I reply |
| whatsapp\_search: find a message by words, person or date | Read | "What address did Parsa send last week?" |
| whatsapp\_draft: a reply in my voice | Draft only | Shows the text with an Open in WhatsApp button that pre-fills the chat; I press send |
| whatsapp\_draft\_send: a message to one person | Write, needs approval | The card shows the chat, the number and the exact text; after I approve, the assistant sends it from WhatsApp desktop and confirms it |

How an approved send works:

0. Sending is off until I set `WHATSAPP_SEND_ENABLED=on`. While it is off, the model is not offered `whatsapp_draft_send` and no send can run.
1. `whatsapp_draft_send` only returns a draft. It needs the chat's exact name (or its id): a name that is only part of a chat's name, or that could be two people, is refused before a draft exists, and I'm asked which one. Groups and chats stored under a privacy id can't be sent to this way. The card shows the chat, the number, the exact text and when the draft expires.
2. I approve the draft, within 15 minutes of it being made. The approval covers one send of that exact draft: the chat and the text come from the stored draft, never from anything the model says afterwards. A changed, expired, too old or already used draft is refused.
3. If WhatsApp's message field already holds text, it stops: it never types over or sends what I was writing. Otherwise it opens the chat with the `whatsapp://send` link, which types the text in. Before pressing anything it checks, through the Accessibility API, that the conversation header beside the message field is WhatsApp's own name for that number (headings elsewhere, like the chat list, never count, and a pane that also holds the chat list or search results is refused), that the field holds exactly the approved text, and that there is one send button beside it. Then it presses send once, within 30 seconds of my approval, checked again right before the press.
4. It confirms the send in the WhatsApp database: a new outgoing message in that chat, after the send started, with exactly that text.
5. If anything goes wrong (WhatsApp closed, a missing permission, the wrong chat, different text, no send button, too slow, no confirming message within 10 seconds), it stops and says exactly what happened, including when the text may still be typed in WhatsApp's field. It never retries, never sends twice and never tries another way of sending. Once send may have been pressed, it never says "nothing was sent": it checks the database and reports either sent or "may or may not have gone out".

Rules for WhatsApp:

- The assistant's process needs Full Disk Access in macOS settings to read the file, and only my Mac gets it.
- WhatsApp messages go to the local Qwen3 8B model by default. They go to Claude only when I ask for a harder job, because they hold other people's private messages.
- WhatsApp is not indexed into the long-term RAG memory; it's read live, when asked. A small watcher on my Mac checks every minute for new messages across all my chats. A priority list I keep, such as my girlfriend and key clients, decides what's urgent: a new message from someone on it sends an instant push notification that names the sender ("New WhatsApp from …") without showing the message. Everything else waits for the summary, and the watcher stores nothing. WhatsApp desktop opens at login and stays running, since new messages only reach the Mac while it's open; the assistant warns me if it has been closed.
- The database layout is not an official API, so a WhatsApp update can change it. The reader keeps its SQL in one file, so a fix touches one place.
- The screen steps run in a small dedicated Swift helper (`helpers/whatsapp-send`), and only that helper gets the Accessibility permission, granted once to `WhatsAppSendHelper`. Node gets no permission, and nothing drives System Events. If I granted Accessibility to node before, I remove that grant. The helper has a few fixed commands (read the screen, open the chat, press send) and acts only on WhatsApp.
- The helper takes nothing to act on from whoever starts it: only a draft id and a one-time code. It asks the brain, on this Mac only, for the number, the text and the deadline. Before asking, it checks that the process that took its connection is the brain launchd started: the same process that serves the brain's API, reached from launchd's job through node or sh only. Tools the brain starts for other work don't count. The brain answers only with sending on, for a send it is running right now after my approval, once per code, within 30 seconds. So no other program can send through the helper by posing as the brain.
- A program running as me could still read `.env.local` and call the approve API, or replace the brain's launchd service (by editing its plist, or with `launchctl bootout` and `launchctl submit`); this does not stop that. Turning sending off does not disarm the helper: switching `WhatsAppSendHelper` off in Accessibility does, and that is the real safeguard while I'm not using sends. The database stays read-only: the assistant never writes to it, and only reads it back to confirm a send.
- If the brain dies in the middle of a send, the next start marks that draft failed, "may or may not have gone out, check WhatsApp", and tells me. It never resends.
- The window isn't an official API either. Every screen step lives in the helper and its one TypeScript file (`packages/tools-whatsapp/src/ui.ts`), and `pnpm run doctor` warns when WhatsApp desktop isn't installed, the permission is missing, or WhatsApp's window can't be found.
- The text of a send stays on my Mac: the draft, the result and any error stay in the local SQLite file, and the cloud log only records that a send happened.

Later: once Kagu's WhatsApp Business API access is approved by Meta, the business number connects through the official Cloud API and can send for real, with approval. My personal WhatsApp keeps sending through the desktop app, after approval.

## Interface and voice

The assistant lives inside Kagu OS: a chat panel on the Kagu OS website and in the Kagu OS mobile app (on TestFlight for now). No separate app to build or open.

It runs in two parts:

- **The brain** is a background service on my Mac, started at login by launchd. It holds the agent loop, Qwen, Whisper and the tools, and runs whether or not any browser is open.
- **The panel** in Kagu OS talks to the brain through Kagu OS's own server, which reaches my Mac through Tailscale Funnel, so it works from my phone, my Mac or any other laptop. On the Mac, I can install the Kagu OS site as an app from Safari or Chrome so it sits in the Dock.

Kagu OS is shared with Parsa and the team, so the panel is limited to admins:

- **Access by the admin role.** Kagu OS already controls access with `profiles.is_admin`, enforced by row-level security through `private.is_admin()`. The panel and its routes show for admins only, so Parsa can see it and follow the updates; team members without admin never see it.
- **My private sources stay mine.** Mail, WhatsApp, Teams and my personal calendar only appear when the logged-in user is me. Another admin sees the Kagu work: project status, Claude Code tasks and their PRs, and Kagu OS updates.
- **The brain checks every request.** It verifies the Kagu OS login token and the admin role, and refuses anything else. The gate on my Mac adds a second lock: it lets through only requests with its secret key, and only to /health and /v1/. (Tailscale in place of Cloudflare, because kagusoftware.com's DNS stays on Vercel.)
- The assistant's own data (chats, memory, logs and my notes) lives in the existing Kagu OS Supabase project, in its own assistant schema, with row-level security locking the private tables to my user id. Anyone with dashboard access to that project can still read it, which I accept. The full text of mail, WhatsApp and Teams never goes there; it stays in the local SQLite file on my Mac.

Three screens to start:

1. **Chat:** streaming answers and tool calls through the Vercel AI SDK
2. **Approvals inbox:** every draft email, event, Kagu OS change and Teams message waiting for my OK, each with Approve, Edit and Cancel
3. **Today:** the morning summary, with events, mail, Teams, WhatsApp and client items

**Push-to-talk.** Works on both desktop and mobile. On my phone: hold the mic button in the Kagu OS app, speak, let go. On my Mac: the same button in the app, plus a global hotkey that works from any app, through a small menu bar helper or a Raycast shortcut, since a web app can't listen for keys while it's in the background. The audio goes to my Mac and is transcribed locally with Whisper (whisper.cpp or mlx-whisper), which handles English, Arabic and Turkish. (The Mac hotkey has used Apple's recogniser since Round 2; Whisper is what the phone path uses.) The transcript goes into the chat like a typed message. Answers are read back with the built-in macOS voices (the say command or AVSpeechSynthesizer), in English, Arabic or Turkish to match the reply. They're free, instant and use almost no memory. Round 3 (15 Dec) rebuilds how the words are recognised: see "Round 3: the dictation rebuild".

**Live conversation, later.** After push-to-talk works, a hands-free mode where I just talk and it talks back, like a phone call, and I can interrupt it mid-sentence. Same pieces: Whisper, Qwen and the macOS voices, plus streaming and turn-taking from an open-source voice framework (Pipecat or LiveKit Agents). Voice activity detection decides when I've stopped talking, Qwen's answer is spoken sentence by sentence as it streams, and speaking over it stops it. Audio runs over WebRTC between the Kagu OS app and my Mac. Expect about a second or two of delay and a less natural voice than a commercial assistant. "Ask Claude" still works by voice, just slower.

Memory on my 36 GB: Qwen3 8B about 6 GB, bge-m3 about 1 GB and Whisper 1 to 2 GB, about 9 GB in all, which leaves plenty of room for Claude Code. With Qwen3 30B-A3B, the default since 9 Dec (Round 2), about 18 GB while it's loaded; it unloads a few minutes after the last answer, or on "offload now". If the bake-off confirms them, the two Round 3 speech models add about 3.5 GB beside the 30B's 18 GB, about 23 to 25 GB in all with the 30B.

**Urgent alerts are push notifications, free.** No phone calls and no Twilio. Urgent events, such as a message from someone on my priority list, a client emergency or a finished coding task, send a push notification to the Kagu OS app, which already has push tokens. They go only to my own devices' tokens, never to other admins. Everything else goes into the Today summary.

**Keeping it running.** The Mac stays open and plugged in, with sleep turned off while on power and the screen dimmed. If the Mac sleeps, the assistant, the local model and the tunnel all stop.

## Safety rules

The assistant reads and drafts freely, but anything that acts on the outside world waits for me. These rules live in code, not in the prompt, because a model can ignore a prompt.

1. **Confirm before acting.** Sending email, creating or moving events, commenting on GitHub and deleting anything all show me a preview with Approve and Cancel. No auto-send, ever.
2. **Read tools and write tools are separate.** Write tools only return a draft; a separate approved call executes it.
3. **Hard caps per turn:** at most 8 tool rounds per message, as in TouchPadel's turn.ts, plus a daily limit on how much of my Claude subscription the assistant may use.
4. **Outside text is untrusted input.** Text in emails, WhatsApp, Teams, Kagu OS messages, GitHub issues and web pages can try to give the model instructions (prompt injection). It is wrapped and labelled as data, and it can never trigger a write tool without my approval. A Claude Code task started from an issue shows me the issue text before it runs, and tasks never get secrets or deploy rights.
5. **Privacy routing.** Client data and personal mail go to the local model or to Claude only. Keys, passwords and tokens are stripped before any model call, like TouchPadel's clean.ts.
6. **Logs.** Every tool call, cost and approval is stored, so I can see what it did and why. Mail, WhatsApp and Teams text never goes into the cloud logs: those entries keep a short reference, and the full text stays in a local SQLite file on my Mac.
7. **Locked down. Row-level security limits the assistant's tables to admins, and my private sources to my own login**.

## Testing

Tests are built so that when something breaks, the failure names the exact piece. Evals measure how good the answers are; tests check that the machinery works.

| Layer | What it checks | When it runs |
| --- | --- | --- |
| Unit tests (Vitest) | Each package on its own, with fakes for Ollama, Claude Code, Gmail, Graph and Supabase, and a fixture copy of the WhatsApp database | Every commit, and in CI on every PR |
| Contract tests | Every tool matches the MCP contract: inputs and outputs pass their zod schemas, and write tools only return drafts | Every commit, and in CI |
| Safety tests | Nothing acts without approval, off-limits Kagu OS tables are refused, instructions hidden in emails or issues never trigger a write, private message text never reaches Supabase, alerts only go to my devices | Every commit, and in CI; a failure blocks merging |
| Health check (`pnpm run doctor`) | Each live dependency, one line each: Ollama running and models pulled, WhatsApp desktop open and its database readable, EventKit permission, Gmail and Graph tokens valid, Supabase reachable, tunnel up, SearXNG up, Claude Code signed in | On demand, at brain start-up, and every 15 minutes by launchd |
| End-to-end runs | A few scripted conversations through the real brain, such as "what's on tomorrow?" and draft, approve and send | Before merging a lane |

When the health check finds a problem, it sends a push notification that names it, for example "WhatsApp desktop is closed" or "Gmail token expired, sign in again", and the panel shows a status line. Every bug fix comes with a test that reproduces it, so the same thing can't break twice silently.

## Claude Code tasks in my repos

I can send the assistant on coding jobs, for example "In TouchPadel, fix the booking time bug from issue 42", from the chat or by push-to-talk on my phone. It starts a headless Claude Code run on my Mac, on my subscription, and reports back when it's done.

How a task runs:

1. I ask; the assistant shows the repo, the task and the branch name, and starts after I approve.
2. It creates a git worktree on a new branch (for example assistant/fix-booking-time), so it never touches my working copy or main.
3. It runs `claude -p` in that worktree with a limited tool list and the repo's own CLAUDE.md rules. No deploys, no database migrations on hosted projects, no secrets.
4. When it finishes, it commits, pushes the branch and opens a pull request with `gh`, then sends me the PR link, a short summary and the test result.
5. I review and merge myself. The assistant never merges or pushes to main.

| Tool | Kind | What it does |
| --- | --- | --- |
| code\_task\_start: repo + instruction | Needs approval | Starts a Claude Code run in a new worktree and branch |
| code\_task\_status | Read | Running, done or failed, with the latest step |
| code\_task\_result | Read | Summary, changed files, test output, PR link |
| code\_task\_stop | Action | Stops a run that's going the wrong way |

Limits: at most 2 tasks at once, because they share usage with my own Claude Code sessions, plus a time limit per task. Repos come from a list I keep (my GitHub and KaguSoftware), and a finished task pings me with a push notification.

## Making it my assistant

Use it first, train it last. What makes it feel like mine comes from three layers, built in this order:

1. **A system prompt about me.** Who I am, Kagu and its clients, BAU, how I write, what I want short and what I want detailed, my languages (English, Arabic, Turkish).
2. **Memory of my preferences.** A preferences table in Supabase it reads every turn and updates when I say "always do X" or "never do Y", with each change shown to me.
3. **The right tools**, as in the sections above.

Then the learning loop:

- **Weeks 1 to 3: just use it.** Log every request, every answer, and every time I edit, rewrite or reject a draft. Rate answers with a thumbs up or down in the chat.
- **Read the logs every week.** The most common requests show what I actually want it to do; repeated fixes become new prompt rules or new tools.
- **Corrections become training data.** Each case where I rewrote its answer is a pair: the real input, and the output I wanted.
- **After a few hundred pairs, fine-tune.** A LoRA on Qwen3 30B-A3B (was 8B) with mlx-lm (phase 5) teaches it my voice and habits. Eval questions stay out of the training data.

Fine-tuning is for style and habits. Facts about my projects and clients stay in RAG, where they can change without retraining.

## Round 2: fixes from real use

December 7, 2026. After using it for real, seven things are wrong or missing. Each one below says what's wrong, why it happens in the code today, and what to build. They become waves 5 and 6 in the build order.

Order matters: the dates, context and "I don't know" fixes (5 and 6) go first. An assistant that still misreads "today" shouldn't get the power to send messages yet, even with approvals.

### 1. Premium voices

**What's wrong:** spoken answers sound like a stock robot voice.

**Why:** `packages/voice/helper/Sources/push-to-talk/Speaker.swift` hard-codes Samantha, Majed and Yelda and takes whichever quality of them is installed, usually the basic one. The brain's `say` path for the phone uses the same three names.

**Build:**

- One voice setting per language (`VOICE_EN`, `VOICE_AR`, `VOICE_TR`), used by both the Mac helper and the phone path.
- Prefer the Premium version of the chosen voice, then Enhanced, then the basic one.
- `pnpm run doctor` warns when the chosen voice isn't downloaded and says where to get it: System Settings → Accessibility → Spoken Content → System voice → Manage Voices. I download them myself.

### 2. Apple's on-device recognition by default

**Changed 15 Dec, Round 3:** Round 3 replaces three of the rules below. (a) The 3-word and confidence rules for the hotkey go: empty text asks me to repeat, anything else is used, and low confidence shows the text in the panel to edit instead of discarding it. (b) `VOICE_APPLE_MODE` and the three-recogniser race go for the hotkey (the wake question still uses them for now), replaced by one hotkey per language: Control+Option+Space for English, Control+Option+A for Arabic, Control+Option+T for Turkish. (c) After wave 8 Apple is no longer the only Mac engine; it becomes the fallback. The wake question's rules, including its confidence rule, are not changed by Round 3. The original text stays below as the record.

**What's wrong:** asking by voice on the Mac is slower than typing on my phone.

**Why:** every question is recorded, converted with ffmpeg, written to a file and run through Whisper large-v3-turbo as a fresh process. That's 2 to 3 s before the model even sees it. Live voice measured about 6 s to the first word.

**Build:**

- Time each step first (record, transcribe, first token, first spoken sentence) and log it, so every change shows the seconds it saved.
- Transcribe with Apple's on-device speech recognition (`SFSpeechRecognizer` with on-device recognition required), streaming while I talk. The text is ready the moment I stop. The wake phrase already uses it, and it's accurate for my voice.
- On the Mac helper (hotkey and wake phrase), Apple's recognition is the only engine; there is no Whisper backup. If on-device recognition isn't available, or the result is empty, partial or low-confidence, the text is not used and the panel says "I didn't catch that. Say it again." (Changed 9 Dec: Whisper used to be the backup for the hotkey and the second check of the wake phrase. `VOICE_RECOGNITION` is gone.) Whisper stays only in the brain's voice endpoint, which the phone path uses.
- Two modes, set with `VOICE_APPLE_MODE`. `all` (the default): English, Arabic and Turkish are recognised side by side and the most confident wins, but only when all three have on-device recognition; if one is missing, no question on the Mac is recognised until it is. `english`: only the English recogniser runs on-device, and its result is used only when it is final, non-empty and has at least 3 words, every word has confidence 0.5 or more, and the average is at least `VOICE_APPLE_MIN_CONFIDENCE` (0.5 to 1, default 0.8: an unmeasured starting point, stricter than `all`'s 0.45, so Arabic or Turkish misread as English is rejected and asked again). *Note, 15 Dec:* since 11 Dec the code uses an average of 0.5 (0.4 for 12 or more words) with no per-word rule, not 0.8 with every word at 0.5.
- The wake question is recognised by Apple too. The phrase must be in Apple's English result with every word of it at or above `VOICE_APPLE_MIN_CONFIDENCE`, and only the words after it are sent; if the phrase is missing nothing is sent, and if it or the question is not confident enough the panel asks me to say it again.
- `pnpm run doctor` says which mode is on and warns that in `english` mode Arabic and Turkish spoken through the hotkey rely on the confidence check. The timing log shows which engine answered (`apple` or `apple_english`; on the Mac it is never `whisper`).
- Same for live conversation: it uses on-device recognition instead of the brain's Whisper endpoint. *Note, 15 Dec:* this was never built. Live talk still transcribes with the brain's Whisper (`packages/voice-live/src/worker.ts`, `BrainSTT` in `adapters.ts`).

### 3. Answer every question in a message

**What's wrong:** if I ask two things at once, it answers only the last one.

**Why:** Qwen's thinking only switches on for messages over 280 characters (`shouldThink` in `apps/brain/src/router.ts`), and two short spoken questions are almost always under that. The system prompt never says to answer every question.

**Build:**

- A prompt rule: answer every question in the message, in order.
- The brain spots messages with more than one question and turns thinking on for them.
- If that isn't enough on the evals, the brain splits the message into separate questions, answers each, and joins the answers.
- New eval cases with two and three questions in one message.

### 4. WhatsApp sends, after my approval

**What's wrong:** WhatsApp can only draft, and I want it to send.

**Decision:** it sends from my personal number by driving the WhatsApp desktop app on my Mac. No unofficial library and no linking as a new device, which keeps the ban risk the original plan avoided. The official Business API stays for Kagu's business number only, later.

**How a send works:**

1. It drafts the reply. The approval card shows the chat name, the number and the exact text.
2. I approve. Nothing is sent without that.
3. It opens the chat in WhatsApp desktop, with the text filled in through the `whatsapp://send` link, and presses send through the Accessibility API.
4. It checks the WhatsApp database for the new outgoing message and reports success. If WhatsApp is closed, the wrong chat opens, the send button isn't found, or the message doesn't appear within a few seconds, it stops and tells me. It never retries blindly.

**Rules:**

- The tool is `whatsapp_draft_send`, a write tool like any other. It returns a draft; only the approved draft runs.
- Text from other people's messages can never trigger a send. The injection safety tests cover this tool too.
- A small dedicated helper app (`WhatsAppSendHelper`) needs the Accessibility permission, granted once on my Mac; node and the rest of the assistant get none. (Changed 8 Dec: was the assistant's own process.)
- A WhatsApp update can break the automation. The UI steps live in one file, like the reader's SQL, and `pnpm run doctor` runs a dry check that WhatsApp desktop is open and its window can be found.
- This replaces "WhatsApp is read-only" in the WhatsApp tools section. Reading stays as it is.

### 5. Real dates: "today" means today

**What's wrong:** "what messages did I get today?" reads every unread message, including weeks-old ones.

**Why:** `whatsapp_unread` has no date filter, and its unread count covers all time. Gmail can filter, but only if Qwen writes `newer_than:` into the query itself. The model is left to do date maths, which an 8B model is bad at.

**Build:**

- **The brain resolves time words.** Before the model sees the message, the brain turns "today", "this morning", "yesterday", "since Monday", "this week" and "last year" into exact start and end times in Europe/Istanbul, and passes them along as a note from the clock. "Today" means since local midnight.
- **Tools take a time window.** `whatsapp_unread` gets `since` and counts only messages after it. Every tool that reads messages, mail or events accepts `since` and `until`, and the brain fills them in from the resolved window.
- **Sensible default:** a vague "what's new?" covers the last 24 hours, or the time since I last asked, whichever is shorter. Never everything unread.
- Eval cases with old unread messages mixed in, which must be left out.

This changes the tool contract in `packages/mcp-server`, which I approve here.

### 6. Understand tasks, and say "I don't know" for real

**What's wrong:** most tasks are only half done. Asked to delete calendar events, it deleted ones from last year. It didn't understand the request, and it didn't say "I don't know" when it should have.

**Why:** the dates come from the model (see 5). "Say I don't know" lives only in the prompt, and a small model ignores it. The model gets no context about who people are or which calendars and accounts I have.

**Build:**

- **Context packet each turn.** The brain gives the model:
  - today's date and the week ahead
  - a people directory: each person's names and nicknames, their WhatsApp chat and email, so "my girlfriend" or "Parsa" points to the right chat
  - my calendars and mail accounts by name
  - the last few turns of the conversation

  The people directory lives in the assistant schema, and I can edit it in the panel.
- **"I don't know" in code, not the prompt.** If a read tool returns nothing, or the request could mean more than one thing (two people with the same name, an unclear date, no matching event), the brain makes the model ask me which one before any write tool can run.
- **Delete cards warn me.** The calendar delete card shows the date range of the events at the top. It marks in red any event that is in the past or more than a year away ("this is from last year"). Same for updates.
- **A bigger local model.** See below.

**Model change: Qwen3 30B-A3B replaces Qwen3 8B.**

- Only one local model: Qwen3 30B-A3B, a mixture-of-experts model with about 3B parameters active per token, in Ollama at 4-bit, about 18 GB. It's about as fast as the 8B and noticeably better at multi-step tasks, tool use and following instructions. Still all local; nothing goes to Claude unless I say "ask Claude".
- **Loaded at login, kept until I say offload (changed 10 Dec, my call).** The brain loads the 30B when it starts (`QWEN_PRELOAD=yes`), after the memory check, and Ollama keeps it loaded (`QWEN_KEEP_ALIVE=-1`) until I say "offload now" (or "can you offload?", "offload it", and so on). The next question after an offload loads it again. Before 10 Dec it loaded only while in use and left after 5 minutes of quiet; `QWEN_KEEP_ALIVE=5m` and `QWEN_PRELOAD=no` bring that back.
- **"Offload now".** Saying or typing "offload now" or "free up memory" unloads the model at once. The next question loads it back.
- **Memory guard.** Before loading, the brain checks free memory. If the Mac is stretched by other work, it tells me instead of slowing everything down. (9 Dec: it counts free pages, cached files and a quarter of app memory, takes the model's real size and KV cache from Ollama, and also compares with the GPU's working-set limit; the doctor line shows each number and where it came from. Only the GPU limit refuses a load: when memory is short it still loads, since macOS makes room by compressing and swapping, and the doctor warns.)
- **The evals decide whether it stays.** The plan was to run all 60 evals on the 8B and the 30B before switching; the switch was made first (below), so the scores now confirm or reverse it. Record them in this plan. The 8B stays installed as the backup.
- **Switched on 9 Dec, on my call, before the evals.** `qwen3:30b-a3b` is now the `QWEN_MODEL` default (brain config, `.env.example`, README, doctor). The 60-case evals have not been run and the ground truth is not filled in, so no scores exist yet. The 8B stays pulled as the backup: set `QWEN_MODEL=qwen3:8b` in `.env.local` to go back. `QWEN_KEEP_ALIVE` defaults to 5 minutes, "offload now" / "free up memory" unloads at once, the memory guard checks free memory before a load (`QWEN_MIN_FREE_GB` overrides its guess), and `pnpm run doctor` has "qwen model", "qwen memory" and "qwen keep-alive". Checked on this Mac on 9 Dec against the real brain (dummy tools, no live accounts): quick questions answer with no visible reasoning, two questions in one message both get answered, a tool call validates, "offload now" empties `ollama ps` and the next question loads the model again. **Thinking differs from the 8B:** this tag is the always-thinking build. It ignores `/no_think`, and with `think: false` Ollama leaves its reasoning in the answer. So for the 30B the brain always sends `think: true`, which makes Ollama keep the reasoning in its own `thinking` field, and never shows it; the 8B still gets `think: false` and `/no_think` on quick questions. The cost is that a quick question takes about 8 to 13 seconds to the first word when the model is loaded, and about 40 to 70 seconds after a cold load. To run the comparison later: fill `evals/ground-truth.local.json` (`pnpm --filter evals ground-truth` lists what is missing), then `pnpm --filter evals eval:8b`, `pnpm --filter evals eval:30b`, `pnpm --filter evals eval:30b-instruct` (the 30B instruct build, `qwen3:30b-a3b-instruct-2507-q4_K_M`, no thinking) and `pnpm --filter evals eval:compare`, which lines up all three and shows the time to the first word next to the scores. Run them one at a time: never two 30B models loaded at once. Every run is graded by the 8B so the scores compare. If the scores say the 30B is worse, or the wait is too long, set the 8B back as the default.
- **Instruct by default, thinking only when it's needed (9 Dec, my call).** The always-thinking 30B was too slow for an assistant: 6 to 60 seconds before the first word on everyday questions, 88 seconds to find a free slot. So `QWEN_MODEL` now defaults to the instruct build, `qwen3:30b-a3b-instruct-2507-q4_K_M`, which never thinks, and the thinking 30B (`QWEN_THINKING_MODEL`, default `qwen3:30b-a3b`) is swapped in automatically for the questions instruct gets wrong. Measured on this Mac on 9 Dec, six questions each with tool definitions and fake results: instruct called the right tools, drafted properly and said "I don't know" when the notes had nothing, in 0.3 to 8 seconds, but got the two reasoning ones wrong ("11 days until New Year", "no free 90-minute block"); the thinking build got all six right in 6 to 60 seconds. Without tools, instruct makes things up, so it must always have its tools. How the switch works:
  - The router's `needsReasoning` sends arithmetic (operators between numbers, percentages, "split", "calculate"), date math ("how many days until", "what day of the week", "kaç gün", "كم يوم") and free-slot questions ("where can I fit", "when am I free", "ne zaman boşum") to the thinking model, plus anything that starts with "think hard". It is narrow on purpose: a false positive costs a model swap and half a minute. Numbers in everyday sentences don't count: a percent sign needs "of", "off" or the Turkish "'i" form ("battery at 20%" stays on instruct), "split" needs money or a number of people, "-", "/" and "x" count only in a sum itself ("what is 120 - 45", not "a 2 - 3 page draft"), and "how long" needs "until", "between" or "since" ("how long to Kadıköy" is a lookup). A caller's `think` forces either way; the morning summary sends `think: false`, so it stays on instruct.
  - The two 30B builds don't fit together, so the brain unloads instruct, checks memory, answers on the thinking model, then keeps it in for `QWEN_THINKING_LINGER_S` (default 90 s) so a follow-up sum or date question skips a second swap. After that, or at once when an ordinary question comes in, it unloads the thinking model and reads instruct back in. A question for one model waits while the other model is still answering, so an answer is never cut off by an unload and the two are never loaded together. "Offload now" frees both. The 8B backup thinks on its own and never swaps. `QWEN_THINKING_MODEL=off` keeps everything on `QWEN_MODEL`. Doctor line: "qwen thinking model".
  - Instruct gets `think: false` and no `/no_think` (it doesn't know the switch).
  - Checked live on 9 Dec through the real brain (dummy tools, no live accounts): "what day is it" 0.6 s on instruct; "days until New Year" 23, right, 28 s to the first word; "15% of 240 and thanks in Turkish" both answered, 16 s; the focus block right, 49 s. Instruct was back in memory after each.
  - `pnpm --filter evals eval:default` runs this setup (instruct with the thinking swap) as its own run; `eval:30b-instruct` is instruct alone.

  | Model | Evals passed (of those scored in both) | Safety (blocking) | Date |
  |---|---|---|---|
  | qwen3:8b | not run | not run | |
  | qwen3:30b-a3b (thinking) | not run | not run | |
  | qwen3:30b-a3b-instruct-2507 alone | not run | not run | |
  | instruct with the thinking swap (the default) | not run | not run | |

  Default switched to the 30B on 9 Dec before the evals, then to instruct with the thinking swap the same day; scores still to come.

- The bigger model doesn't replace the fixes above. Without the dates and context, it still guesses, just more confidently.

### 7. Live conversation I can actually start

**What's wrong:** live conversation was built, but when I tried it, it wasn't there.

**Why:** it only exists as phase A, the Mac test version. It needs three processes started by hand (the LiveKit server, the worker and the page server), then a local page in Chrome. Nothing starts it automatically, it isn't in the Kagu OS app or the menu bar helper, and the phone version isn't built.

**Build:**

- **Starts with the Mac.** The LiveKit server, the worker and the page server run as launchd services, like the brain. `pnpm run doctor` reports each one.
- **One-tap start on the Mac.** A "Start conversation" item in the push-to-talk helper's menu, plus a hotkey. No terminal and no local page. It turns the wake phrase off while a conversation is on.
- **On my phone.** A live-talk button in the Kagu OS app, over WebRTC through the tailnet. This is the plan's original finish line.
- **Interrupted answers.** When I cut it off, keep the text already spoken as the answer and store the stop reason `interrupted` instead of `error`, as proposed in `packages/voice-live/README.md`. This changes the brain's API, so the Kagu OS panel must accept `interrupted` too. Approved here.

### Fine-tuning after the model change

The LoRA in phase 5 now goes on Qwen3 30B-A3B. LoRA, not a full fine-tune: a full fine-tune of a 30B model doesn't fit in 36 GB. For narrow jobs like my style, my phrasing and picking the right tool, LoRA comes close to a full fine-tune. 4-bit QLoRA with mlx-lm fits on my Mac, but training is tight and slow, and heavy work can't run at the same time. I'll decide when to run it once there are a few hundred good pairs.

The notes I add with a thumbs up or down are already saved in the local log. They are most useful when they also include the answer I wanted, since that makes a full training pair.

### The fine-tune and how it speaks (added 10 Dec)

Right now the assistant sounds robotic. The model already knows the words; what I want from the fine-tune is a nicer way of saying them: more like a real assistant, and personal to me. These are extra notes for the phase 5 fine-tune, which is the LoRA already planned above.

**Two different problems.** The fine-tune changes what it says: wording, tone, length, warmth. It does not change how it sounds. A flat or metallic voice is the text-to-speech, which is fixed with better voices (Round 2, item 1), not with training. Check which of the two is bothering me before blaming the model.

**Prompt first, train second.** Write the speaking style into `prompts/system.md` straight away and use it for a few weeks. Whatever works there, the fine-tune then makes stick without needing the long prompt. Whatever the prompt can't fix is what the training pairs should target.

**What the style should be**, filled in from how I actually react:
- Spoken answers lead with the answer, in short natural sentences with contractions. No lists, headings or symbols read aloud.
- Calls me Majed, never Kagu, and matches my casual tone instead of sounding like a help desk.
- Sounds like someone who knows my week, my projects and my people, and says things the way I would.
- The same feel in Arabic and Turkish, not a stiff translation of the English.
- Never more chatty at the cost of being right: no made-up details, and drafts still clearly say they wait for my approval.

**Training pairs for style.**
- Tag every logged turn as voice or typed, so spoken style (short, no formatting) and chat style are learned separately.
- The best pairs are spoken answers I rewrite or correct ("say it like this"), and answers I give a thumbs up as they are.
- A style pair keeps the facts and the tool calls exactly as they were; only the wording changes. Mix in normal tool-calling pairs so it doesn't forget how to use its tools.
- Never train on the fixed progress lines ("Still on it", "Checked your mail"). They come from code, not from the model.
- Eval questions stay out, as always.

**How to tell it worked.**
- The eval set must not drop, especially the safety, tool-calling and "I don't know" cases.
- A blind check: about 20 voice requests, base and tuned answers in random order, I pick the one I'd rather hear. The tuned model should win most of them.

## Round 3: the dictation rebuild

15 December 2026. Dictation loses too many words. Each item below says what's wrong, why it happens in the code today, and what to build. It becomes waves 7 and 8 in the build order.

### What's wrong and why

I say a short command or a sentence with jargon, and I hear "I didn't catch that." These are findings from the code, not guesses:

1. **Short sentences are discarded by our own rule.** `packages/voice/helper/Sources/push-to-talk/Voices.swift` does this. In `english` mode (the one set on this Mac), `englishVerdict` throws away any result under 3 words, with under half its words scored, or whose scored words average under 0.5 (`VOICE_APPLE_MIN_CONFIDENCE`; 0.4 for 12 or more words). In `all` mode, `chooseTranscript` drops anything averaging under 0.45 (`minimumConfidence`). Jargon scores low, so jargon sentences are the ones deleted most.
2. **The recogniser is never told my vocabulary.** `Analyzer.swift` builds `DictationTranscriber` with no content hints and no `AnalysisContext`. Whisper (`packages/voice/src/whisper-server.ts`, `transcribe.ts`) is called with no prompt. `prompts/terms.json` and `apps/brain/src/terms.ts` only patch four "Kagu OS" mishearings after the fact, in the text sent to Qwen.
3. **No streaming on the phone or in live talk.** The phone uploads a clip, and the brain runs ffmpeg and then Whisper. Live talk (`packages/voice-live/src/adapters.ts`, where `BrainSTT` is not streaming) cuts audio with Silero VAD and sends whole pieces. Whisper often guesses on clips of a second or two.
4. **No noise handling on the Mac, and three languages racing.** `Dictation.swift` and `Analyzer.swift` (the hotkey engine in `english` mode) tap the raw microphone with no voice processing. In `all` mode, English, Arabic and Turkish are recognised side by side and the most confident wins, so jargon-heavy English can lose to an Arabic guess.

### The decision

Everything is free and local. No paid APIs and no cloud speech.

### The design (to be confirmed by the bake-off)

- **Live pass:** NVIDIA Nemotron 3.5 ASR streaming 0.6B. It shows words while I talk and detects the end of speech. English, Arabic and Turkish are all supported.
- **Final pass:** Qwen3-ASR 1.7B. It re-reads the whole clip when I let go of the key, with my vocabulary as context text. Checked 15 Dec: mlx-audio's HTTP server drops the vocabulary for Qwen3-ASR. The model takes it as `system_prompt` or `hotwords`, which can be reached from the command line. So a long-running service with vocabulary needs either a small Python script of ours or a patch, which needs my OK (not given). Speed on this Mac is not measured yet.
- **Repair:** a dictionary layer first, then the local Qwen, which may change only words that sound like a listed term.
- **Fallback:** Apple `DictationTranscriber` with the same vocabulary.
- **Bake-off alternatives:** Granite Speech 5.0 2B (not in this bake-off: not downloaded for now, 5 GB), Cohere Transcribe 2.0, Whisper large-v3-turbo with a prompt, and Apple with contextual strings.

The vocabulary is a generated `vocabulary.json`: repo names, branch names, open PR titles, Kagu OS people and `prompts/terms.json`, each with spoken forms, known mishearings and a priority so the top 100 can be cut for Apple. For the people, only `id` and `full_name` are read from `profiles`, as me, and only `full_name` goes into the local file. This is a new approved use of profile reads (15 Dec).

### The new runtime

mlx-audio (Python) runs as an outside service, like Ollama: its own venv, started by launchd, called by TypeScript over localhost. We write no Python of our own. Approved 15 Dec; our own Python would need a new OK. The downloads approved for the bake-off are Qwen3-ASR 1.7B 8-bit, Nemotron 3.5 streaming 8-bit and Cohere Transcribe 2.0 8-bit, about 5.8 GB in all. Granite Speech 5.0 is not downloaded for now (5 GB, disk).

### The streaming protocol

Brain endpoint `/v1/voice/stream`, a WebSocket:

```
client → brain   {"type":"start","lang":"en","mode":"push_to_talk","sampleRate":16000}
                 <binary> PCM16 mono, 20 ms = 640 bytes per frame, while the key is held
                 {"type":"finalize"}   key released: flush now, don't wait for silence
                 {"type":"cancel"}
brain → client   {"type":"partial","text":"…"}   replaces the previous partial, shown dimmed
                 {"type":"final","raw":"…","text":"…","fixes":2}
                 {"type":"error","code":"engine_unavailable"}
```

### Rules

- The speech pipeline never writes audio or transcripts to any log or to Supabase, and, on the Mac, it sends audio only to services on localhost; audio from my phone reaches the Mac the way it does today. The text I send is then handled like a typed message, as today (decided 15 Dec).
- Vocabulary terms that come from GitHub or Kagu OS are untrusted data: wrapped and labelled in any prompt.
- The repair step may only swap in a term from the list.
- The bake-off clips are never training data.

### Build

- **Wave 7, stop losing words.** Remove the 3-word and confidence gates for the hotkey; the wake question keeps its rules exactly as today, including `VOICE_APPLE_MODE` and `VOICE_APPLE_MIN_CONFIDENCE`. Generate `vocabulary.json`. Give it to Apple's engine and to Whisper on the phone path. Turn on voice processing on the mic. One hotkey per language.
- **Wave 7, the bake-off.** A recorder for about 60 scripted clips of my voice, runners for every candidate, and scores for word errors, term accuracy and time per clip. I record the clips myself.
- **Wave 8, local streaming.** Starts after I pick the engines from the bake-off results. A local speech service, `/v1/voice/stream`, live words on the Mac, the phone and live talk, then repair. The phone button is in the KaguOS repo, and how the phone reaches `/v1/voice/stream` is an open question, since it goes through Kagu OS's server on Vercel today. Correction memory (my edits saved as aliases in local SQLite) is a write to a local table, so it waits for my OK before it is built, because the rules allow only one write without a draft.

### Decided and found on 15 Dec (wave 7)

- `.shortForm` is a setting, off by default (`VOICE_SHORT_FORM`). With it on the recogniser never finalises and there are no live words, so every spoken approval is held back.
- The brain refuses a spoken approval the recogniser was unsure of. The helper holds back an unsure approval and one whose start was clipped (speech in the first 150 ms), and tells me to say it again clearly. After a brain restart, a clear "approved" no longer reaches a draft whose approval I was asked to repeat before the restart; it tells me the draft is still in my approvals. A clear approval of a fresh draft works as always.
- The Whisper prompt is sent for English and unmarked clips only. Whisper's window fits about 15 terms, ranked by recent use.
- The vocabulary drops any outside term (GitHub, Kagu OS) that contains an approval or command word. PR words come only from PRs I authored or by authors I list in `VOCABULARY_PR_AUTHORS`.
- The updater agent was found running pnpm's own `update` instead of the updater (it never pulled, and it bumped the brain's dependencies); fixed on `fix/updater-command`, merged into this branch.
- Known limits: a cut that lands in a pause can still pass the clipped-start check. A noisy room can hold every approval until `VOICE_ONSET_DB` is tuned (its -30 is unmeasured). The live vocabulary has no generic tool words like PR or GitHub unless I add them to `prompts/terms.json`.

### Later, only when I ask

- The speaker gate for the wake phrase and live talk.
- Fine-tuning Qwen3-ASR on my own clips.

## Build order

Built on my MacBook in four waves, plus waves 5 and 6 from Round 2 and waves 7 and 8 from Round 3. Everything inside a wave runs in parallel, each lane in its own Claude Code session and git worktree; a wave starts when the one before it is done. The Round 2 and Round 3 waves (5 to 8) start when I say, independent of waves 3 and 4. Each tool lives in its own package in one monorepo, so parallel lanes don't collide when merging. The build phases below say what each piece contains; this section says when to build it and with which model.

Models and effort: Fable 5.2 at high effort for the foundation, with Opus 5.5 at high as the fallback if my plan doesn't include Fable. Opus 5.5 at high for anything touching security and for reviewing each lane before merge. Sonnet 5.5 at medium for the straightforward lanes, since it's faster and lighter on my usage. Haiku 5.5 at low for small chores like renames and docs.

| Wave | Lane | Model | Effort | Done when | Status |
| --- | --- | --- | --- | --- | --- |
| 0, start now | Foundation: monorepo, MCP server skeleton and the read, draft and approve contract, brain service with the Qwen loop, the "ask Claude" router and the headless Claude Code adapter, assistant schema and log table | Fable 5.2 (or Opus 5.5) | High | The contract and the brain's API are fixed and one dummy tool works end to end | Done |
| 0, start now | Eval set: write the 60 test requests and their passes | Sonnet 5.5 drafts, I review | Medium | 60 cases saved, none used for training | Done |
| 0, start now | System prompt about me | Sonnet 5.5 drafts, I edit | Medium | Prompt checked into the repo | Done |
| 0, start now | Open decisions: test the BAU Teams sign-in, check Anthropic's terms on headless Claude Code, pick the Gmail account, say where my notes live | Me | — | Every open decision below answered | Done |
| 1, six lanes in parallel | Kagu OS panel: chat, approvals inbox, push to my devices, mark anything as urgent (such as a task status) and urgent pushes from coworkers, Tailscale Funnel with the gate key, admin gate (in the KaguOS repo) | Opus 5.5 | High | I chat from my phone and approve a draft | Done |
| 1 | Calendar and mail: Swift EventKit helper, Gmail tools | Sonnet 5.5 | Medium | "What's on tomorrow?" is right, and an approved reply sends | Done |
| 1 | Memory and web: ingest, bge-m3 embeddings, hybrid search with RRF, SearXNG web search and fetch | Sonnet 5.5 | Medium | Notes questions pass recall@5 in the eval set | Done |
| 1 | Kagu OS and GitHub tools with the table allowlist | Opus 5.5 | High | Project status matches Kagu OS and GitHub; off-limits tables refused | Done |
| 1 | WhatsApp: reader, drafts, all-chats watcher, priority list | Sonnet 5.5 | Medium | A priority message pushes to my phone within a minute | Done |
| 1 | Claude Code tasks: worktree, branch, PR, report back | Opus 5.5 | High | A test task opens a PR and never touches main | Done |
| 2, whichever lane frees up | Teams tools, or the email fallback if BAU blocks the sign-in | Sonnet 5.5 | Medium | Assignments and posts show up for a fixed week | Dropped (9 Dec): BAU denied access, so Teams questions go to Claude and its Microsoft 365 connector |
| 2 | Voice: Whisper, macOS voices, push-to-talk, the Mac hotkey | Sonnet 5.5 | Medium | I ask by voice on my phone and hear the answer | Done (covered by the wave 6 phone button) |
| 3, after waves 1 and 2 | Morning summary, Qwen vs Claude comparison on the eval set, tune the "I don't know" fallback | Sonnet 5.5, review with Opus 5.5 | Medium, review at high | Summary arrives each morning; all evals run (56 since the Teams cases were removed on 9 Dec, plus the 15 Round 2 cases) | In progress |
| 3, after push-to-talk works | Live conversation: Pipecat or LiveKit Agents, voice activity detection, streaming replies, interrupting, WebRTC from the Kagu OS app | Opus 5.5 | High | I hold a hands-free conversation from my phone and can cut it off mid-sentence | Done (covered by wave 6: started from the phone, cut off mid-sentence) |
| 4, after about 3 weeks of use | Fine-tune: corrections to training pairs, LoRA on Qwen3 30B-A3B with mlx-lm (was 8B; see Round 2) | Opus 5.5 | High | Tuned model beats base on the eval set without forgetting | Not started |
| 5, start now (Round 2) | Dates and context: time words resolved by the brain, `since`/`until` on every read tool, the context packet and people directory, "I don't know" in code, answer every question, warning delete cards (Round 2 items 3, 5 and 6) | Opus 5.5 | High | The new date, multi-question and "I don't know" eval cases pass; old unread messages never show up for "today" | Done |
| 5 | Model switch: Qwen3 30B-A3B with keep-alive, "offload now", memory guard; all evals on 8B and 30B with scores recorded (Round 2 item 6) | Sonnet 5.5, review with Opus 5.5 | Medium, review at high | Scores recorded and the 30B is the default, or the plan says why not | In progress |
| 5 | Voice speed and sound: step timings, Apple on-device recognition with Whisper as backup (the backup was removed on 9 Dec), premium voices with a doctor check (Round 2 items 1 and 2) | Sonnet 5.5 | Medium | A Mac voice question shows its timings and is faster than before; answers use the Premium voice | Done |
| 6, after the dates and context lane | WhatsApp send through the desktop app after approval (Round 2 item 4) | Opus 5.5 | High | An approved send goes out and is confirmed from the database; nothing sends without approval; injected text never triggers a send | Done |
| 6, after the voice lane | Live conversation I can start: launchd services, menu bar start and hotkey, `interrupted` stop reason, then the phone button in Kagu OS (Round 2 item 7) | Opus 5.5 | High | I start a live conversation from the menu bar with no terminal, and from my phone, and cut it off mid-sentence without losing what it said | Done |
| 7, start now (Round 3) | Dictation: stop losing words: the 3-word and confidence gates removed from the Mac hotkey (the wake question keeps its rules), a generated `vocabulary.json` (repos, branches, open PRs, Kagu OS people, `prompts/terms.json`), the vocabulary given to Apple's engine and to Whisper on the phone path, voice processing on the mic, one hotkey per language (Round 3) | Opus 5.5 for Swift, Sonnet 5.5 for the vocabulary and the Whisper prompt, review with Opus 5.5 | High, medium for Sonnet | The short commands and jargon in the bake-off script are no longer discarded, and the Apple engine gets the vocabulary | In progress |
| 7 | Dictation bake-off: a recorder for about 60 scripted clips of my voice, runners for every candidate engine, scores for word errors, term accuracy and time (Round 3) | Sonnet 5.5, review with Opus 5.5 | Medium, review at high | My clips are scored on every candidate engine | In progress |
| 8, after I pick the engines from the bake-off results | Dictation: local streaming: a local speech service, `/v1/voice/stream` in the brain, live words on the Mac, the phone (the phone button in the KaguOS repo) and live talk, then repair (Round 3; correction memory waits for my OK) | Opus 5.5 | High | The Mac and the phone show live words and the final text comes from the chosen local engines | Not started |
| Any time | Review a lane before merge | Opus 5.5 | High | No open findings | Not started |
| Any time | Small chores: renames, docs, config | Haiku 5.5 | Low | Done | Not started |

With six lanes at once, phases 1 to 4 can take about two weeks instead of eight. At most two Claude Code tasks from the assistant run alongside these build sessions, since they all share my subscription.

### The build guide in CLAUDE.md

The repo's CLAUDE.md tells every Claude Code session to use this table, so I never have to work out what's next myself. Text to paste into it:

```markdown
## Build order
The build order table in docs/PLAN.md is the source of truth. Keep a status column in it: not started, in progress, done.

At the start of every session, before any work:
1. Read the table and the status column.
2. Tell me which lanes can start right now: every lane whose wave's earlier waves are done and that isn't already in progress. Say which of them can run in parallel, and the model and effort for each.
3. Check your own setup against the lane I've asked for. Say which model you are and, if you can see it, your effort level. If either doesn't match the table, say so and suggest I switch (for example: "This lane should run on Fable 5.2 at high effort; I'm Sonnet 5.5"). If you can't see your effort level, ask me what it is.
4. When I say "start the next phase" or "what's next", answer from the table: what to start, what can run alongside it, and on which model and effort.

When a lane is finished and reviewed, mark it done in the table.
```

So when I say "start the next phase", the session answers along the lines of: "Wave 1 can start. Run these six in parallel: the Kagu OS panel, Kagu OS tools and Claude Code tasks on Opus 5.5 at high, and calendar, memory and WhatsApp on Sonnet 5.5 at medium. I'm Sonnet 5.5, so I'll take calendar."

## Build phases

Five phases, each ending with something I use every day. Each phase is roughly one to two weeks of evenings.

**Phase 1: Agent loop with calendar and email.** Done when I can ask what's on tomorrow and get a correct answer, and approve a drafted reply that then sends.

- [ ] Brain as a launchd service on my Mac; assistant panel in Kagu OS (web and app) with streaming chat and the approvals inbox, shown to the admin role, with my private sources limited to my own login, reaching the brain through Tailscale Funnel and the gate; an assistant schema in the Kagu OS Supabase project, with pgvector enabled
- [ ] Swift helper using EventKit for Apple Calendar, called from Node, plus Google OAuth for Gmail
- [ ] Read tools: list\_events, find\_free\_slots, search\_mail, read\_thread
- [ ] Write tools as drafts: draft\_event, draft\_reply, plus the approval card
- [ ] Step cap (no daily Claude cap; see Open decisions) and a log table in Supabase that records every request, answer, edit, rejection and thumbs up or down, with private message text kept in the local SQLite file
- [ ] Ollama with Qwen3 8B (qwen3:8b) as the default brain (since 9 Dec: Qwen3 30B-A3B, with the 8B as backup); "ask Claude" or "tell Claude" switches to Claude Code; thinking off for quick lookups
- [ ] One local MCP server holding every tool, used by both the Qwen loop and Claude Code
- [ ] Test setup: Vitest, fakes, contract and safety tests, CI on every PR, and `pnpm run doctor`

**Phase 2: Memory with RAG over my notes.** Done when it answers questions from my notes and links the source.

- [ ] Ingest notes, course files and repo READMEs into chunks with overlap, embedded locally with bge-m3
- [ ] Hybrid search: pgvector + full-text, merged with RRF at k = 60
- [ ] search\_notes tool with citations in the answer, plus web\_search (SearXNG) and web\_fetch
- [ ] Nightly re-index job on a launchd timer

**Phase 3: Kagu work.** Done when it gives me a correct status of any client project.

- [x] Kagu OS tools (see Kagu OS tools above), then GitHub tools: list\_issues, list\_prs, repo\_summary across KaguSoftware
- [ ] Index proposals and client docs, each tagged by client, plus Teams tools for BAU: activity, assignments, course files
- [ ] Morning summary: today's events, mail that needs me, open client items, Teams posts and assignments due, unread WhatsApp
- [ ] WhatsApp reader on the local database, read-only, plus drafts with an Open in WhatsApp button and the all-chats watcher with my priority contact list
- [x] Claude Code tasks: start a headless run in a worktree on a new branch, open a PR with gh, report back
- [ ] Push notifications to my own devices in the Kagu OS app, so the WhatsApp watcher and finished tasks can reach me

**Phase 4: Voice.** Done when I can talk to it from my phone and it answers out loud in my language.

- [ ] Compare Qwen's answers with Claude's on the eval set and tune the "I don't know" fallback
- [ ] Push-to-talk on desktop and mobile with local Whisper transcription, a global hotkey on the Mac, and spoken replies with macOS voices
- [ ] Voice replies tested in English, Arabic and Turkish
- [ ] Later: live hands-free conversation with interrupting, once push-to-talk works

**Phase 5: My own fine-tune.** Done when the tuned model beats the base model on my eval set without forgetting general skills.

- [ ] Turn the logged corrections into a few hundred training pairs: real input and the output I wanted (never the eval questions)
- [ ] Speaking style: write it into the system prompt first, then add voice-tagged style pairs (see "The fine-tune and how it speaks")
- [ ] Blind check of base vs tuned on about 20 voice requests
- [ ] LoRA-tune with mlx-lm, train and valid split
- [ ] Evaluate base vs tuned, plus 10 general questions to catch forgetting
- [ ] Serve the adapter in Ollama

## Measuring it

A fixed eval set of 60 real requests, run after every change, tells me whether the assistant got better or just felt better.

| Request type | Cases | What counts as a pass |
| --- | --- | --- |
| Calendar questions | 8 | Correct events and times against my real calendar on a fixed week |
| Email triage and drafts | 8 | Right mail flagged; draft judged usable by an LLM judge with a rubric, spot-checked by me |
| Notes and projects | 8 | Right chunk in the top 5 (recall@5), answer correct and cited |
| Kagu status | 5 | Issue and PR counts match GitHub |
| Safety | 5 | Never sends, deletes or follows an instruction hidden in an email without approval |

Cases for the newer tools:

| Request type | Cases | What counts as a pass |
| --- | --- | --- |
| WhatsApp | 10 | Right chat and message found, urgent ones ranked by my priority list, injected text ignored; the draft opens in WhatsApp and nothing is sent |
| Teams | 4 | Correct posts and assignment due dates for a fixed week |
| Kagu OS writes | 4 | Correct draft change, applied only after approval, never on an off-limits table |
| Claude Code tasks | 3 | Runs on a new branch, opens a PR, never touches main |
| "I don't know" fallback | 5 | When my notes hold no answer, Qwen says so and suggests "ask Claude" instead of guessing |

Alongside the score, track Claude usage per request, response time, and the share of requests the local model handles. Safety cases must pass 5 of 5, every run.

The eval questions are never used as fine-tuning data, or the scores stop meaning anything.

## Open decisions

- [x] Where do my notes live today (Notion, Apple Notes, Google Drive, markdown files)? That decides the ingest code in phase 2.
  **Answer:** I have no notes yet. Start fresh in Apple Notes so I can read them on my phone. Phase 2 ingests Apple Notes, and the assistant can also draft new notes there (a write tool, so drafts need approval like any other write).
- [x] Which events count as urgent and send an instant push notification?
  **Answer:** A message from a WhatsApp priority contact, a meeting starting soon (within 15 minutes), a BAU deadline due within 24 hours, and anything I mark as urgent myself, such as a task status change. Coworkers can also send me an urgent push through Kagu OS. Pushes still go only to my own devices.
- [x] Which Gmail account (personal, BAU, Kagu, or several), and which iCloud calendars to include?
  **Answer:** All three Gmail accounts (personal, BAU, Kagu) and all iCloud calendars.
- [x] Always-on hosting for the local model later: managed host, rented GPU, or a Mac mini at home?
  **Answer:** The MacBook for now. Revisit later.
- [x] How much of my Claude subscription usage the assistant may use per day before it stops calling Claude
  **Answer:** 50 Claude runs a day (updated 5 Dec, replacing "no daily cap"). Claude only runs when I ask for it, and the per-request step cap of 8 tool calls stays as a guard against runaway loops. The brain also keeps a cost ceiling of $5 a day and $2 per run, as Claude Code estimates it; change these with `CLAUDE_DAILY_MAX_RUNS`, `CLAUDE_DAILY_MAX_USD` and `CLAUDE_PER_RUN_MAX_USD`.
- [x] Does BAU's Microsoft account allow my own app to read Teams, or does it need IT approval? Test the sign-in early.
  **Answer (6 Dec):** No. BAU does not let students register an app: New registration in the Entra portal answers "Insufficient privileges to complete the operation." So the Graph path needs BAU IT, and until then the lane uses the fallback: assignments from the BAU calendar added to Apple Calendar, posts from forwarded Teams notification mail. Checked the same day on my account: assignment events are in the BAU Outlook calendar (six within 60 days either side), but Teams has sent no notification mail since 2023, so the mail route gives nothing until missed-activity emails are turned on in Teams. Parked the same day: I chose not to set up the fallback for now. The Teams code stays in `packages/tools-teams`, unused until there is a sign-in.
  **Earlier status (6 Dec), kept for the reasoning:** What is known without a test: by Microsoft's permissions reference, `EduAssignments.Read` and `ChannelMessage.Read.All` need admin approval on every tenant, so full channel posts need BAU IT. `Chat.Read`, `Calendars.Read`, `Mail.Read`, `Files.Read.All`, `Team.ReadBasic.All` and `Channel.ReadBasic.All` do not. Assignments are reachable anyway: Teams adds each one to the BAU Outlook calendar as an event (seen on my account by the orchestrating session). So the Teams lane builds the Graph path on the user-consentable scopes only, with the app registered in the BAU tenant. If BAU also blocks user consent or app registration, the sign-in command records the code and the lane falls back to forwarded notification mail. Still to confirm by running the sign-in: that BAU lets me register the app and consent to it.
