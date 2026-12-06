# Live conversation

Hands-free talk with interrupting: Pipecat or LiveKit Agents, voice activity detection, Whisper, Qwen streamed sentence by sentence to macOS voices, WebRTC from the Kagu OS app. Builds on packages/voice.

**Wave:** 3, after push-to-talk works · **Model:** Opus 5.5 · **Effort:** High

**Done when:** I hold a hands-free conversation from my phone and can cut it off mid-sentence.

See docs/PLAN.md for the full spec.

## How it works

LiveKit Agents (the TypeScript SDK) runs the turn-taking: Silero voice activity detection on this Mac decides when I have stopped talking, and talking over the answer for half a second stops it. The pieces it calls are ours:

- **Hearing:** each utterance goes to the brain's `/v1/voice/transcribe` (Whisper), so only one Whisper is loaded.
- **Answering:** my words go to the brain's `/v1/chat`, so tools, approvals and logs work as in typed chat. When I interrupt, the request is closed and the brain stops the turn.
- **Speaking:** `say` renders each sentence and the audio is played through the room, so the browser's echo cancellation can tell my voice from the answer.

The worker is a separate process that never loads the tool packages (no second brain, no second WhatsApp watcher). The LiveKit server must be on this Mac or the tailnet: a LiveKit Cloud URL is refused, because agents-js uploads traces to LiveKit Cloud whenever it talks to one.

## Phase A: on the Mac

Needs the brain running, and the LiveKit server (`brew install livekit`). Three processes, from this folder:

```
livekit-server --config livekit.yaml
pnpm exec tsx --env-file=../../.env.local src/worker.ts dev
pnpm exec tsx --env-file=../../.env.local src/page-server.ts
```

Then open http://127.0.0.1:7890 in Chrome and press Start talking. While testing, untick the wake phrase item ("Hey bro") in the push-to-talk helper's menu, so the helper does not wake as well.

`livekit.yaml` keeps signalling (TCP 7880) and media (UDP 7882) on 127.0.0.1 and turns the TCP media fallback off. `livekit-server --dev` alone would open media ports on Wi-Fi and the tailnet. The key pair is LiveKit's dev pair, which is acceptable only because nothing outside this Mac can reach the server.

`src/smoke.ts` checks the whole loop without a microphone. It speaks a question made with `say` into a room, waits for the spoken answer, talks over it, and checks that the answer stops and the agent takes up the new words. It makes two or three real brain turns, so keep its question harmless:

```
pnpm exec tsx --env-file=../../.env.local src/smoke.ts
```

### What it measured (6 Dec 2026, M3 Pro, qwen3:8b)

- **First word of the answer:** about 6 s after I stop talking. Of that, about 0.5 s is the voice detector waiting for silence, 2 to 3 s is Whisper through the brain, about 0.6 s is Qwen's first text, and about 2 s goes to the first full sentence plus `say`. Whisper is the biggest piece to cut.
- **Talking over the answer:** the audio pauses within about half a second. Once my words are transcribed (2 to 3 s later), the old answer and its brain request are dropped and the agent answers what I said. If it was only noise, the answer resumes after 4 s.
- **The first 3 s of a conversation's first answer cannot be interrupted.** That is LiveKit's echo-cancellation warmup, and it happens once per session.

## Known gap: interrupted answers

When I cut an answer off, the brain stores that turn with the answer "Stopped." and stop reason `error` (apps/brain/src/brain.ts, `runTurn`). So:

1. The words already spoken are lost: on the next turn the model does not know what it said before I interrupted.
2. Every interruption is counted as an error in the logs.

Proposed fix, a brain change that needs Majed's OK: when a turn is aborted, keep the text streamed so far as the answer and store a distinct stop reason, `interrupted`. Adding `interrupted` to `StopReasonSchema` changes the brain's API in `apps/brain/src/api.ts`, so the Kagu OS panel would need to accept it too.
