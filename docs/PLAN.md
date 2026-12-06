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
  router --> qwen["Qwen3 8B (Ollama)"]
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

**Who answers.** The local Qwen3 8B answers everything by default. Claude only steps in in two cases:

1. **I say so.** A request that starts with "ask Claude" or "tell Claude" goes to Claude, by text or by voice. Nothing else switches it, so no guessing about when to escalate.
2. **Coding tasks.** Anything sent as a task in a repo always runs on Claude Code automatically, without my having to say "ask Claude".

To keep Qwen from making things up: when the search over my notes finds nothing relevant, it says it doesn't have that, and suggests "ask Claude" instead of guessing. Every answer shows which model wrote it. Qwen3's thinking mode is off for quick lookups and on only for longer asks, so simple answers come back fast.

## Tech stack

Everything builds on tools I already use at Kagu, so the new learning is the AI parts, not the plumbing.

| Layer | Choice | Why |
| --- | --- | --- |
| App and chat UI | A panel inside Kagu OS (website on Vercel and the mobile app), Vercel AI SDK; the brain runs as a launchd service on my Mac | My main stack; the AI SDK streams the chat from the brain. Kagu OS's server calls the brain through Tailscale Funnel and a small gate on my Mac that checks a secret key, and forwards my login, so the phone app never meets an extra login screen |
| Strong model, on request | Claude through Claude Code in headless mode (claude -p) on my own subscription, the same way youtube-majed's worker does it; an API key only as a fallback | Hard reasoning, planning, long drafts. Personal use only. It shares usage limits with my own Claude Code sessions, and I check Anthropic's current terms before building on it |
| Default model, local | Qwen3 8B through Ollama (qwen3:8b, 4-bit by default, about 5 GB; about 6 GB with context), later with my own LoRA. Backup: Llama 3.1 8B | Strong at tool calling and structured output, handles English, Turkish and Arabic, and leaves plenty of my 36 GB free for Claude Code agents running at the same time |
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

Off limits to every tool: project\_secrets, contracts, transactions, payment edits, profiles and memberships, and deleting any row. Changes to those stay manual in Kagu OS.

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

WhatsApp is read-only, and the assistant never sends anything. It drafts a reply, and I send it myself with one tap.

How reading works: the WhatsApp desktop app on my Mac keeps its messages in a local SQLite database (ChatStorage.sqlite, under \~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/). The assistant opens that file read-only. It never logs in to WhatsApp or links as a device, so there is no unofficial client and no risk of a ban for breaking WhatsApp's terms.

| Tool | Kind | What it does |
| --- | --- | --- |
| whatsapp\_unread: chats with new messages since I last looked | Read | "Anything from clients on WhatsApp today?" |
| whatsapp\_chat: recent messages in one chat or group | Read | Context before I reply |
| whatsapp\_search: find a message by words, person or date | Read | "What address did Parsa send last week?" |
| whatsapp\_draft: a reply in my voice | Draft only | Shows the text with an Open in WhatsApp button that pre-fills the chat; I press send |

Rules for WhatsApp:

- The assistant's process needs Full Disk Access in macOS settings to read the file, and only my Mac gets it.
- WhatsApp messages go to the local Qwen3 8B model by default. They go to Claude only when I ask for a harder job, because they hold other people's private messages.
- WhatsApp is not indexed into the long-term RAG memory; it's read live, when asked. A small watcher on my Mac checks every minute for new messages across all my chats. A priority list I keep, such as my girlfriend and key clients, decides what's urgent: a new message from someone on it sends an instant push notification that names the sender ("New WhatsApp from …") without showing the message. Everything else waits for the summary, and the watcher stores nothing. WhatsApp desktop opens at login and stays running, since new messages only reach the Mac while it's open; the assistant warns me if it has been closed.
- The database layout is not an official API, so a WhatsApp update can change it. The reader keeps its SQL in one file, so a fix touches one place.

Later: once Kagu's WhatsApp Business API access is approved by Meta, the business number connects through the official Cloud API and can send for real, with approval. My personal WhatsApp stays read-only.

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

**Push-to-talk.** Works on both desktop and mobile. On my phone: hold the mic button in the Kagu OS app, speak, let go. On my Mac: the same button in the app, plus a global hotkey that works from any app, through a small menu bar helper or a Raycast shortcut, since a web app can't listen for keys while it's in the background. The audio goes to my Mac and is transcribed locally with Whisper (whisper.cpp or mlx-whisper), which handles English, Arabic and Turkish. The transcript goes into the chat like a typed message. Answers are read back with the built-in macOS voices (the say command or AVSpeechSynthesizer), in English, Arabic or Turkish to match the reply. They're free, instant and use almost no memory.

**Live conversation, later.** After push-to-talk works, a hands-free mode where I just talk and it talks back, like a phone call, and I can interrupt it mid-sentence. Same pieces: Whisper, Qwen and the macOS voices, plus streaming and turn-taking from an open-source voice framework (Pipecat or LiveKit Agents). Voice activity detection decides when I've stopped talking, Qwen's answer is spoken sentence by sentence as it streams, and speaking over it stops it. Audio runs over WebRTC between the Kagu OS app and my Mac. Expect about a second or two of delay and a less natural voice than a commercial assistant. "Ask Claude" still works by voice, just slower.

Memory on my 36 GB: Qwen3 8B about 6 GB, bge-m3 about 1 GB and Whisper 1 to 2 GB, about 9 GB in all, which leaves plenty of room for Claude Code.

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
| Health check (`pnpm doctor`) | Each live dependency, one line each: Ollama running and models pulled, WhatsApp desktop open and its database readable, EventKit permission, Gmail and Graph tokens valid, Supabase reachable, tunnel up, SearXNG up, Claude Code signed in | On demand, at brain start-up, and every 15 minutes by launchd |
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
- **After a few hundred pairs, fine-tune.** A LoRA on Qwen3 8B with mlx-lm (phase 5) teaches it my voice and habits. Eval questions stay out of the training data.

Fine-tuning is for style and habits. Facts about my projects and clients stay in RAG, where they can change without retraining.

## Build order

Built on my MacBook in four waves. Everything inside a wave runs in parallel, each lane in its own Claude Code session and git worktree; a wave starts when the one before it is done. Each tool lives in its own package in one monorepo, so parallel lanes don't collide when merging. The build phases below say what each piece contains; this section says when to build it and with which model.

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
| 2, whichever lane frees up | Teams tools, or the email fallback if BAU blocks the sign-in | Sonnet 5.5 | Medium | Assignments and posts show up for a fixed week | In progress |
| 2 | Voice: Whisper, macOS voices, push-to-talk, the Mac hotkey | Sonnet 5.5 | Medium | I ask by voice on my phone and hear the answer | In progress |
| 3, after waves 1 and 2 | Morning summary, Qwen vs Claude comparison on the eval set, tune the "I don't know" fallback | Sonnet 5.5, review with Opus 5.5 | Medium, review at high | Summary arrives each morning; all 60 evals run | In progress |
| 3, after push-to-talk works | Live conversation: Pipecat or LiveKit Agents, voice activity detection, streaming replies, interrupting, WebRTC from the Kagu OS app | Opus 5.5 | High | I hold a hands-free conversation from my phone and can cut it off mid-sentence | In progress |
| 4, after about 3 weeks of use | Fine-tune: corrections to training pairs, LoRA on Qwen3 8B with mlx-lm | Opus 5.5 | High | Tuned model beats base on the eval set without forgetting | Not started |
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
- [ ] Ollama with Qwen3 8B (qwen3:8b) as the default brain; "ask Claude" or "tell Claude" switches to Claude Code; thinking off for quick lookups
- [ ] One local MCP server holding every tool, used by both the Qwen loop and Claude Code
- [ ] Test setup: Vitest, fakes, contract and safety tests, CI on every PR, and `pnpm doctor`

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
