# Voice

Whisper transcription (whisper.cpp or mlx-whisper), macOS voices for replies in English, Arabic and Turkish, push-to-talk, the Mac global hotkey.

**Wave:** 2 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** I ask by voice on my phone and hear the answer.

See docs/PLAN.md for the full spec.

## The Mac hotkey (push to talk)

`helper/` is a small Swift menu bar app. Hold the hotkey, speak, let go: it records while the key is held, sends the audio to the brain on this Mac, puts the transcript into the chat like a typed message, and reads the answer aloud. It speaks on this Mac with the built-in voices, one sentence at a time as the answer is written, so it starts talking before the answer is finished. Pressing the key again while it is thinking or speaking cuts it off and starts a new question. Follow-up questions stay in one conversation until you pick "New conversation" in its menu.

A floating panel near the bottom of the screen shows what it is doing: Listening (with a bar that follows your voice), Transcribing, Thinking (with what it heard), Speaking (with the sentence being said), or what went wrong. It never takes the keyboard or the mouse, and it hides when the assistant is done. A short sound marks the start and end of listening.

Build it and open it:

```
packages/voice/helper/build.sh
open packages/voice/helper/.build/PushToTalk.app
```

The first launch shows the macOS Microphone prompt. Rebuilding changes the app's signature, so macOS asks again after each rebuild. The hotkey uses no Accessibility or Input Monitoring permission.

Settings, read from `.env.local` at the repo root when it starts (real environment variables win):

| Name | Default | What it does |
| --- | --- | --- |
| `VOICE_HOTKEY` | `ctrl+opt+space` | The key to hold, for example `cmd+shift+k`. It needs at least one modifier. |
| `BRAIN_LOCAL_TOKEN` | none | How the helper signs in to the brain as me. Read at start, never stored in the app. |
| `BRAIN_PORT` | `8787` | The brain's port. |
| `VOICE_HUD` | `on` | The floating status panel. `off` leaves only the menu bar icon. |
| `VOICE_SOUNDS` | `on` | The short sounds when listening starts and stops. `off` silences them. |
| `VOICE_ACCESS` | `admin` | Who may use the voice endpoints: `admin` (same as chat) or `owner` (only me). |

Checks that need no microphone:

```
packages/voice/helper/.build/PushToTalk.app/Contents/MacOS/push-to-talk --check
packages/voice/helper/.build/PushToTalk.app/Contents/MacOS/push-to-talk --ask question.m4a --out answer.m4a
```

`--check` prints the hotkey, whether the token was found and whether the brain is running, never the token. `--ask` sends a recorded question through the same calls the hotkey uses and prints how long each step took. `--demo` walks the status panel through its states.

It does not start at login by itself. To do that, add `PushToTalk.app` under System Settings > General > Login Items.
