# Live conversation

Hands-free talk with interrupting: LiveKit Agents, voice activity detection, Whisper, Qwen streamed sentence by sentence to macOS voices, WebRTC from the Kagu OS app. Builds on packages/voice.

**Wave:** 3, after push-to-talk works; finished in Round 2 (item 7) · **Model:** Opus 5.5 · **Effort:** High

**Done when:** I start a live conversation from the menu bar with no terminal, and from my phone, and cut it off mid-sentence without losing what it said.

See docs/PLAN.md for the full spec.

## How it works

LiveKit Agents (the TypeScript SDK) runs the turn-taking: Silero voice activity detection on this Mac decides when I have stopped talking, and talking over the answer for half a second stops it. The pieces it calls are ours:

- **Hearing:** each utterance goes to the brain's `/v1/voice/transcribe` (Whisper), so only one Whisper is loaded.
- **Answering:** my words go to the brain's `/v1/chat`, so tools, approvals and logs work as in typed chat. When I interrupt, the request is closed and the brain stops the turn.
- **Speaking:** `say` renders each sentence and the audio is played through the room, so echo cancellation can tell my voice from the answer.

The worker is a separate process that never loads the tool packages (no second brain, no second WhatsApp watcher). The LiveKit server must be on this Mac or the tailnet: a LiveKit Cloud URL is refused, because agents-js uploads traces to LiveKit Cloud whenever it talks to one.

A live conversation can do no more than typed chat: the worker and the page only reach `/v1/chat` and `/v1/voice/transcribe`, write tools still only make drafts, and drafts are approved in the approvals inbox as always (`src/live.safety.test.ts`).

## On the Mac: the services and the menu bar

Three launchd services start at login and restart if they stop, like the brain:

| Service | Label | Listens on | Log |
| --- | --- | --- | --- |
| LiveKit server | `com.majed.assistant.livekit` | 127.0.0.1:7880 (UDP 7882) | `data/voice-live-livekit.log` |
| Worker | `com.majed.assistant.voice-live-worker` | health check on 127.0.0.1:7891 | `data/voice-live-worker.log` |
| Page server | `com.majed.assistant.voice-live-page` | 127.0.0.1:7890 | `data/voice-live-page.log` |

The plists are in `launchd/`, with placeholders for the repo path and the tools. The install script fills them in, checks them with `plutil`, copies them to `~/Library/LaunchAgents` and starts them. Run it from the repo, after `brew install livekit`:

```
pnpm --filter @assistant/voice-live run services:install
```

`--dry-run` writes the filled-in plists to a temp folder and prints the launchctl commands without installing anything; `--uninstall` stops the three and removes their plists. Running the install again restarts them with any changes. `pnpm doctor` shows one line each ("live: livekit server", "live: worker", "live: page server"): a warning while they are not installed, a failure when one is installed but stopped or not answering.

Then start a conversation from the push-to-talk helper: "Start conversation" in its menu, or `⌃⌥L` (`VOICE_LIVE_HOTKEY`). A small "Live conversation" panel opens with the page from the page server (`/?embedded=1`), which joins a new room with the microphone and starts by itself; the menu bar icon shows listening, thinking or speaking. Press the key again, pick "End conversation" or close the panel to end it. The wake phrase is off while a conversation is on and comes back afterwards if it was on, however the conversation ended.

It also ends by itself, and says why:

- after 5 minutes of listening without speech (`VOICE_LIVE_IDLE_MINUTES`, 1 to 120; there is no "never"; time spent thinking or speaking does not count), so a forgotten panel does not keep the microphone open and read answers to whoever is in the room;
- if the page reports nothing within 20 seconds, the page server answers with an error, or `livekit-client.js` does not load;
- if the worker does not join within 12 seconds, or leaves mid-conversation (the worker stopped);
- if the connection to the LiveKit server is lost.

The install script refuses to install over a LiveKit server, worker or page server started by hand: it names the process holding the port and how to stop it. On a re-install it waits for each old job to be gone before starting the new one.

The worker runs with `start` (production mode), but with one warm process and no CPU load limit: by default it would keep four processes and refuse rooms whenever the Mac is over 70% busy, which it often is while Claude Code works.

`livekit.yaml` keeps signalling (TCP 7880) and media (UDP 7882) on 127.0.0.1 and turns the TCP media fallback off. `livekit-server --dev` alone would open media ports on Wi-Fi and the tailnet. The key pair is LiveKit's dev pair, which is acceptable only because nothing outside this Mac can reach the server.

http://127.0.0.1:7890 in Chrome still works as the test page. To run the three by hand instead of as services (from this folder):

```
livekit-server --config livekit.yaml
pnpm run worker
pnpm run page-server
```

`src/smoke.ts` checks the whole loop without a microphone. It speaks a question made with `say` into a room, waits for the spoken answer, talks over it, and checks that the answer stops and the agent takes up the new words. It makes two or three real brain turns, so keep its question harmless:

```
pnpm exec tsx --env-file=../../.env.local src/smoke.ts
```

### What it measured (6 Dec 2026, M3 Pro, qwen3:8b)

- **First word of the answer:** about 6 s after I stop talking. Of that, about 0.5 s is the voice detector waiting for silence, 2 to 3 s is Whisper through the brain, about 0.6 s is Qwen's first text, and about 2 s goes to the first full sentence plus `say`. Whisper is the biggest piece to cut.
- **Talking over the answer:** the audio pauses within about half a second. Once my words are transcribed (2 to 3 s later), the old answer and its brain request are dropped and the agent answers what I said. If it was only noise, the answer resumes after 4 s.
- **The first 3 s of a conversation's first answer cannot be interrupted.** That is LiveKit's echo-cancellation warmup, and it happens once per session.

## Interrupted answers

When I cut an answer off while the brain is still writing it, the brain keeps the text it had streamed (thinking left out, separate model rounds as separate paragraphs) as the turn's answer and stores the stop reason `interrupted` (apps/brain/src/brain.ts, `runTurn`), so the next turn knows what was said and the logs do not count it as an error. Cut off before any text, the answer is "Stopped.". Approved in docs/PLAN.md, Round 2 item 7.

**`interrupted` is opt-in per client.** Only a request with the header `X-Assistant-Stop-Reasons: interrupted` gets this behaviour; the worker sends it on every `/v1/chat`. Without the header, a cut-off turn is stored and returned exactly as before ("Stopped.", `error`), and reading a conversation back with `GET /v1/conversations/:id` turns any stored `interrupted` (from a live voice session) into `error`. So the Kagu OS panel, which parses the stop reason with the original four values, keeps working whatever order things are merged in.

What is and is not covered today:

- **Covered:** I talk over the answer while the brain is still writing it (long answers, tool calls, "ask Claude"). The kept text is what was streamed, which can be a sentence or two ahead of what `say` had spoken.
- **Not covered, and the usual case:** Qwen often finishes writing long before the answer is read out. Cut off after that, the turn was already stored as `answered` with the whole answer. Nothing is lost, but the model thinks I heard all of it, and the turn does not show `interrupted`.

**Proposed, not built (needs Majed's OK, since it is a new brain route):** `POST /v1/turns/:id/spoken` with `{ "spoken": "<the text that was actually played>" }`, sent by the worker when a turn's speech is cut off (LiveKit's synchronized transcript gives the played text). Local token or owner only, only for the caller's own turn, only once, and only if `spoken` is a prefix of the stored answer (so it can shorten an answer, never write a new one). It would set the answer to `spoken` and the stop reason to `interrupted` locally, and add a cloud log row with no text for private turns. The worker would need the `turnId`, which `turn.started` already carries.

Also open, from Round 2 item 2: live voice still hears through the brain's Whisper, not Apple's on-device recognition.

## Handoff: the live-talk button in the Kagu OS app

The phone button lives in the KaguOS repo. Nothing there is changed by this lane; this is what it needs. **Two Mac-side pieces are not built yet, because each needs Majed's OK first** (they change the brain's API and what the tailnet can reach):

- **A room-token route on the brain**, `POST /v1/voice/live/token`, added by the voice package, so it goes through the existing Funnel and gate like every other `/v1/` call.
- **LiveKit reachable on the tailnet**: signalling over TLS with `tailscale serve --bg --https=7443 http://127.0.0.1:7880` (so the phone uses `wss://<mac>.<tailnet>.ts.net:7443`), media on UDP 7882 on the Mac's tailnet address (`rtc.node_ip` and `rtc.ips` in `livekit.yaml`), and the dev key pair replaced by a real one in a `key_file` under `data/` that only Majed's user can read. Funnel cannot carry WebRTC media, so the phone must have Tailscale on.

### What the button calls

1. The app asks the Kagu OS server for a room, with Majed's Kagu OS login as for chat.
2. The Kagu OS server calls the brain, as it does for `/v1/chat`: `POST /v1/voice/live/token` with `Authorization: Bearer <Majed's Kagu OS access token>` and the gate's secret header. Empty JSON body `{}`.
3. The brain answers `200` with

   ```json
   { "url": "wss://<mac>.<tailnet>.ts.net:7443", "token": "<LiveKit JWT>", "room": "live-<uuid>", "expiresAt": "2026-12-08T10:15:00.000Z" }
   ```

   The token is for one new room, identity `majed`, 15 minutes, may publish audio and subscribe, may not send data messages or administer the room.
4. The app joins with `@livekit/react-native` (needs a development build, not Expo Go, and the microphone permission), turns the microphone on with echo cancellation, plays the agent's audio, and shows the agent's state from the participant attribute `lk.agent.state` (`initializing`, `listening`, `thinking`, `speaking`). The button's second press calls `room.disconnect()`. If no agent joins within about 12 seconds, it disconnects and says the assistant's live voice is not running.

**Auth: Majed only, as his own user.** The Kagu OS server calls the brain with Majed's own Kagu OS login token, never the Supabase service role key. The route answers only for the owner (`caller.role === "owner"`), whatever `VOICE_ACCESS` says. Errors use the brain's shape `{ "error": { "code", "message" } }`: `403 forbidden` for any other admin, `401` for no or a bad login, `503 live_unavailable` when the LiveKit server or the worker is down. The reason is that the worker answers through the brain with the local token, which is Majed, so anyone else in the room would hear Majed's mail and messages. The button shows only for Majed; other admins never see it.

### The panel can opt in to `interrupted` later

Today the panel never receives `interrupted`: it does not send the opt-in header, so it gets `error` as before. To opt in, the panel must, in one change:

1. add `"interrupted"` to its stop reason enum (kagu-os `src/lib/assistant/brain-api.ts`),
2. send `X-Assistant-Stop-Reasons: interrupted` on `/v1/chat` and `GET /v1/conversations/:id` (through its server route to the brain),
3. show such an answer as it is with a small "interrupted" label, not as an error, and not offer "retry" for it.

Opting in also changes what its own Stop button stores: the text streamed so far, instead of "Stopped.".

### What to test

- Unit, in KaguOS: the server route forwards Majed's own token (never the service role key) and refuses everyone else before calling the brain; the button is hidden for other admins; once the panel opts in, it parses `interrupted` in both the stream and the history, and without the header it still only sees the four old values.
- On the phone (by hand, Tailscale on): start, ask "what time is it", hear the answer, talk over a long answer and hear it stop, ask a follow-up that needs the previous answer, end the call, and check that the turns show in the chat with `interrupted` where I cut in.
- With Tailscale off: the button says it cannot reach the Mac, and nothing hangs.
- As another admin: no button, and the route returns 403.
- A write request by voice ("draft a reply to ..."): only a draft appears in the approvals inbox; nothing is sent.
