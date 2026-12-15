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

`--dry-run` writes the filled-in plists to a temp folder and prints the launchctl commands without installing anything; `--uninstall` stops the three and removes their plists. Running the install again restarts them with any changes. `pnpm run doctor` shows one line each ("live: livekit server", "live: worker", "live: page server"): a warning while they are not installed, a failure when one is installed but stopped or not answering.

Then start a conversation from the push-to-talk helper: "Start conversation" in its menu, or `⌃⌥L` (`VOICE_LIVE_HOTKEY`). A small "Live conversation" panel opens with the page from the page server (`/?embedded=1`), which joins a new room with the microphone and starts by itself; the menu bar icon shows listening, thinking or speaking. Press the key again, pick "End conversation" or close the panel to end it. The wake phrase is off while a conversation is on and comes back afterwards if it was on, however the conversation ended.

It also ends by itself, and says why:

- after 5 minutes of listening without speech (`VOICE_LIVE_IDLE_MINUTES`, 1 to 120; there is no "never"; time spent thinking or speaking does not count), so a forgotten panel does not keep the microphone open and read answers to whoever is in the room;
- if the page reports nothing within 20 seconds, the page server answers with an error, or `livekit-client.js` does not load;
- if the worker does not join within 12 seconds, or leaves mid-conversation (the worker stopped);
- if the connection to the LiveKit server is lost.

The install script refuses to install over a LiveKit server, worker or page server started by hand: it names the process holding the port and how to stop it. On a re-install it waits for each old job to be gone before starting the new one.

The worker runs with `start` (production mode), but with one warm process and no CPU load limit: by default it would keep four processes and refuse rooms whenever the Mac is over 70% busy, which it often is while Claude Code works.

The LiveKit service starts through `src/livekit-launch.ts`, which builds the server's config: signalling (TCP 7880) and media (UDP 7882) on 127.0.0.1, the TCP media fallback off, and nothing on Wi-Fi. With `LIVEKIT_BIND` set to this Mac's tailnet address (for the phone) it adds that one address and its interface, and refuses to start on LiveKit's public dev key pair or a secret shorter than 32 characters, saying why in `data/voice-live-livekit.log` (`pnpm run doctor`'s "live: network" line says the same). The key pair is read by name, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`, from `.env.local` or the Keychain (service `majed-assistant`), and handed to the server in its environment; it is never written to a plist, a config file or the repo. On 127.0.0.1 only, the dev pair is acceptable because nothing outside this Mac can reach the server. `livekit.yaml` is the same loopback-only config, for running the server by hand.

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

## Muting the microphone

The page has a Mute button next to Stop, for when people around me are talking. Muted, it turns red with a crossed-out microphone and the line below says "Muted, not listening". It stays muted until I press it again or the conversation ends; a new conversation starts unmuted.

- **In the page:** the microphone track is muted (`setMicrophoneEnabled(false)`), so only silence is sent. The microphone itself stays open, so macOS still shows it in use and unmuting is immediate.
- **In the worker** (`src/mic-mute.ts`): it follows the track's mute state in the room, drops audio before voice detection and Whisper, and throws away what it had half heard.
- **The answer is not touched.** It keeps playing, and one that my voice had paused resumes.

Muting drops everything that has not become a turn yet, including a finished question still being transcribed (2 to 3 s). Wait for "Thinking" before muting if the question should count. The idle limit still runs while muted, and the menu bar icon still says listening.

The worker's half also works for the phone, but the Kagu OS app has no button for it yet: `src/components/assistant/live-talk-button.tsx` needs the same toggle, calling `room.localParticipant.setMicrophoneEnabled(!muted)`, with `aria-label="Mute microphone"`, `aria-pressed`, and its state reset when the conversation ends. The token and the brain need no change.

## Interrupted answers

When I cut an answer off, the turn keeps only what I heard, with the stop reason `interrupted`, so the next turn's context holds only that and the logs do not count it as an error. Approved in docs/PLAN.md, Round 2 item 7, and the spoken-text route on 8 Dec.

Two pieces do it:

- **While the brain is still writing:** the brain keeps the text it had streamed (thinking left out, separate model rounds as separate paragraphs) when the worker closes the request (apps/brain/src/brain.ts, `runTurn`). Cut off before any text, the answer is "Stopped.".
- **After the brain has finished writing**, which is the usual case because Qwen writes much faster than `say` speaks: LiveKit adds the assistant message with only the text that was played (its synchronized transcript) and `interrupted` set. The worker matches it to the brain turn it came from (it keeps each turn's id from `turn.started` and the text it streamed) and sends it to `POST /v1/turns/:id/spoken`. The brain shortens the stored answer to it. The next chat waits for that report, 2 seconds at most, so its history is already shortened.

`POST /v1/turns/:id/spoken` takes `{ "spoken": "<text actually played>" }` (at most 20,000 characters, no other fields) and answers `{ "turnId", "answer", "stopReason" }`. It only ever shortens one turn (apps/brain/src/spoken.ts):

- owner only (the local token, or Majed's own login), and only for his own turn;
- only the latest finished turn of its conversation, within 10 minutes of it finishing, and only once;
- only for a turn that ended with an answer (`answered`, `step_cap` or `interrupted`), and only for text that is not empty;
- only if the text, with thinking removed and spaces ignored, is how the stored answer starts or how everything the turn streamed starts (text before a tool call, Claude's in-between messages), so it can never write new words. The streamed text is kept for this in the local SQLite file only, never in Supabase or the cloud log;
- it changes that turn's answer and stop reason and nothing else: no draft is made, run or approved, and nothing new goes to Supabase or the cloud log, so a private answer stays local.

If nothing at all was played, LiveKit adds no message, and the turn keeps its whole answer.

**`interrupted` is opt-in per client.** Only a request with the header `X-Assistant-Stop-Reasons: interrupted` gets it; the worker sends it on `/v1/chat` and on the spoken-text call. Without the header, a cut-off turn is stored and returned exactly as before ("Stopped.", `error`), and `GET /v1/conversations/:id` turns any stored `interrupted` (from a live voice session) into `error`, as does the spoken-text response. So the Kagu OS panel, which parses the stop reason with the original four values, never sees it.

Also open, from Round 2 item 2: live voice still hears through the brain's Whisper, not Apple's on-device recognition.

## Phone: setting it up

The brain side is built; nothing is exposed until these settings are changed by hand. All of them are names in `.env.local` (or, for the key pair, the Keychain):

| Name | Default | What it does |
| --- | --- | --- |
| `LIVEKIT_BIND` | `127.0.0.1` | Where LiveKit can be reached besides this Mac. Only this Mac's tailnet address (`tailscale ip -4`, 100.64.0.0/10) is accepted; never `0.0.0.0` or a Wi-Fi address. |
| `LIVE_PUBLIC_URL` | none | What the phone connects to: `wss://<mac>.<tailnet>.ts.net:7443`, from `tailscale serve`. Tailnet addresses only. |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | LiveKit's dev pair | The server's key pair. Required (secret at least 32 characters) once `LIVEKIT_BIND` is not 127.0.0.1. In `.env.local`, or in the Keychain under the service `majed-assistant` with the name as the account. |

Signalling goes over TLS through `tailscale serve` to 127.0.0.1:7880; media goes over UDP 7882 on the tailnet address directly (Funnel cannot carry WebRTC media), so the phone must have Tailscale on. `pnpm run doctor`'s "live: network" line checks the bind, the key pair, the public URL and that Tailscale has the address; the install script makes the same checks and refuses to install a server that would refuse to start. The exact steps are in the pull request that added this.

## Handoff: the live-talk button in the Kagu OS app

The phone button lives in the KaguOS repo: KaguSoftware/KaguOs pull request #1 (branch `lane/live-talk`, merged 9 Dec 2026). This is what it does. The Mac side is built: the route below and LiveKit on the tailnet, once Majed has done the setup above.

### What the button calls

1. The app asks the Kagu OS server for a room, with Majed's Kagu OS login as for chat.
2. The Kagu OS server calls the brain, as it does for `/v1/chat`: `POST /v1/voice/live/token` with `Authorization: Bearer <Majed's Kagu OS access token>` and the gate's secret header. Body: `{}` (or empty; anything else is refused).
3. The brain answers `200` with

   ```json
   { "url": "wss://<mac>.<tailnet>.ts.net:7443", "token": "<LiveKit JWT>", "room": "live-<uuid>", "identity": "majed", "expiresAt": "2026-12-08T10:15:00.000Z" }
   ```

   The token is for that one new room, identity `majed`, 15 minutes, may publish audio and subscribe, may not send data messages, create or administer rooms: exactly what the Mac's panel gets (both come from `mintRoomToken` in packages/voice). The worker joins every new room by itself.
4. The app joins `url` with `token` using `livekit-client` in the browser. Kagu OS is a Next.js web app, and its iOS/Android app (`mobile/` in the KaguOS repo) is an Expo WebView around the same site, so one web button serves Safari, the home-screen web app and the app. The app needs version 1.1.0, which adds the microphone permission; older versions show "Update the Kagu OS app for live talk, or open Kagu OS in Safari or Chrome". It does what the Mac page does (`src/page-server.ts`): `new Room({ audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`, `connect`, `localParticipant.setMicrophoneEnabled(true)`, then `room.startAudio()`, all inside the button's tap, because iOS only plays audio and opens the microphone from a user gesture. It shows the agent's state from the participant attribute `lk.agent.state` (`initializing`, `listening`, `thinking`, `speaking`). The button's second press calls `room.disconnect()`. If no agent joins within about 12 seconds, or the agent leaves, it disconnects and says the assistant's live voice is not running. It should also end after 5 minutes of listening without speech, as the Mac does, and disconnect when the app goes to the background.

**Auth: Majed only, as his own user.** The Kagu OS server calls the brain with Majed's own Kagu OS login token, never the Supabase service role key. The route answers only for the owner (`caller.role === "owner"`), whatever `VOICE_ACCESS` says, because the worker answers through the brain with the local token, which is Majed, so anyone else in the room would hear his mail and messages. The button shows only for Majed; other admins never see it.

Errors use `{ "error": { "code", "message" } }`:

- `401` no or a bad login (the brain's sign-in check);
- `403 forbidden` any other admin;
- `400 invalid_request` a body other than `{}`;
- `503 live_unavailable` the phone path is not set up (local bind, no `LIVE_PUBLIC_URL`, or the dev key pair), or the LiveKit server or the worker is not running. `message` says which, in plain words.

### What changes in Kagu OS

One change in the KaguOS repo (pull request #1), reviewed by Majed like any other:

1. `src/lib/assistant/brain-api.ts`: a zod schema for the token response above (`url` must be `wss://`, `room` must start with `live-`, `identity` must be `majed`).
2. `src/lib/assistant/brain.ts`: `liveToken()` on the brain client, `POST /v1/voice/live/token` with `{}`, through the same `send` as chat, so it carries the caller's own access token and the gate header. Never the service role key.
3. `src/app/api/assistant/live/route.ts`: `POST`, using `assistantBrain()` from `access.ts` (admins only, the caller's own token). It returns the brain's answer or its error as it is: 403 for another admin, 503 with the brain's message when live voice is not running.
4. `src/components/assistant/live-talk-button.tsx`: the button, with `livekit-client` added to package.json. It shows only when `GET /v1/status` says `role: "owner"`, which the panel can already read, so other admins never see it, and the brain refuses them anyway.
5. Its place in the assistant chat (`src/components/assistant/chat.tsx`), above the input, when `isOwner`.
6. `mobile/app.config.ts`, in a separate commit: `NSMicrophoneUsageDescription`, `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS`, version 1.1.0. It needs a new EAS build and store release.

No security header change is needed: the app's pages send no Content-Security-Policy (only `/sw.js` does), so the `wss://…ts.net:7443` connection is allowed. If a CSP is added later, it needs `connect-src` for `LIVE_PUBLIC_URL`. No Supabase table or migration is involved.

### The panel can opt in to `interrupted` later

Today the panel never receives `interrupted`: it does not send the opt-in header, so it gets `error`. To opt in, the panel must, in one change:

1. add `"interrupted"` to its stop reason enum (kagu-os `src/lib/assistant/brain-api.ts`),
2. send `X-Assistant-Stop-Reasons: interrupted` on `/v1/chat` and `GET /v1/conversations/:id` (through its server route to the brain),
3. show such an answer as it is with a small "interrupted" label, not as an error, and not offer "retry" for it.

Opting in also changes what its own Stop button stores: the text streamed so far, instead of "Stopped.".

### What to test

- Unit, in KaguOS: the server route forwards Majed's own token (never the service role key) and refuses everyone else before calling the brain; the button is hidden for other admins; it handles each error above; once the panel opts in, it parses `interrupted` in both the stream and the history, and without the header it still only sees the four old values.
- On the phone (by hand, Tailscale on): start, ask "what time is it", hear the answer, talk over a long answer and hear it stop, ask a follow-up that needs what it said, end the call. The cut-off turn keeps only the part that was spoken.
- With Tailscale off: the button says it cannot reach the Mac, and nothing hangs.
- As another admin: no button, and the route returns 403.
- With the Mac's worker stopped: the route returns 503 and the button says so.
- A write request by voice ("draft a reply to ..."): only a draft appears in the approvals inbox; nothing is sent.
