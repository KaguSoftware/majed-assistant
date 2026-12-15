# Voice

Whisper transcription (whisper.cpp or mlx-whisper), macOS voices for replies in English, Arabic and Turkish, push-to-talk, the Mac global hotkey.

**Wave:** 2 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** I ask by voice on my phone and hear the answer.

See docs/PLAN.md for the full spec.

## The Mac hotkey (push to talk)

`helper/` is a small Swift menu bar app. Hold the hotkey, speak, let go: it records while the key is held, sends the audio to the brain on this Mac, puts the transcript into the chat like a typed message, and reads the answer aloud. It speaks on this Mac with the built-in voices, one sentence at a time as the answer is written, so it starts talking before the answer is finished. Pressing the key again while it is thinking or speaking cuts it off and starts a new question. Follow-up questions stay in one conversation until you pick "New conversation" in its menu.

A floating panel near the bottom of the screen shows what it is doing: Listening (with a bar that follows your voice), Transcribing, Thinking (with what it heard), Speaking (with the sentence being said), or what went wrong. It never takes the keyboard or the mouse, and it hides when the assistant is done. A short sound marks the start and end of listening.

### "Hey Habibi"

The helper can also listen for a wake phrase, so no key is needed: say "Hey Habibi" and ask, in one breath or after a pause. It records until you stop talking, then answers like a push-to-talk question. The question can be in English, Arabic or Turkish; the phrase itself is said as in English. It is off until you turn it on.

- Anyone in the room, or a video or call on the speakers, can say the phrase, so wake questions are kept apart from hotkey questions:
  - They have their own conversation and never join the hotkey's.
  - The answer is only spoken and shown if every tool it used is on the wake allowlist, `VOICE_WAKE_TOOLS`, which is web search and web fetch unless you change it. If it used any other tool (notes, calendar, Kagu OS, GitHub, code tasks, mail, WhatsApp, Teams), made a draft, or had a tool blocked, it is not spoken or shown, speech stops at once if it had started, and the panel says "That needs the hotkey". The next wake question starts a new conversation. Hotkey questions are answered as before.
- The phrase is recognised on this Mac by Apple's on-device speech recognition; if that is not available the listener refuses to start rather than use Apple's servers.
- Where the audio and text go: the recording is recognised on this Mac by Apple's on-device recogniser and the audio is not sent anywhere. Only the question's text goes to the brain on this Mac (127.0.0.1); it goes into the chat like a typed question and is logged the same way, which includes the brain's cloud log unless the turn is private.
- The recording starts just before the phrase (up to 4 seconds before when the recogniser gives no timing), so only the words after the phrase in Apple's result are sent. The phrase must be in Apple's English result with every word of it at or above `VOICE_APPLE_MIN_CONFIDENCE` (0.5 by default). If it is not, nothing is sent and the panel says the phrase was heard but no question was caught.
- While it is on, the microphone is open all the time, so macOS shows its orange microphone dot. Nothing is written to disk while it waits, but the last 15 seconds of audio sit in memory, because the recogniser can report the phrase seconds after it was said.
- It stops listening for the phrase while the assistant is thinking or speaking, so it cannot wake itself. The hotkey still cuts in at any time. Changing the microphone mid-question drops the question and says so.
- The phrase only counts as "hey" (or how the recognisers mishear it, such as "hay") followed by the name. "Ok bro", "yo bro", "hi bro" or "hello bro" do not wake it.
- Turn it on or off with "Listen for “Hey Habibi”" in the helper's menu; the choice is remembered and wins over `.env.local`. With no choice saved, `VOICE_WAKE=on` in `.env.local` turns it on at start. `VOICE_WAKE_PHRASE` changes the phrase.
- The first time, macOS asks to allow Speech Recognition for Push to Talk.

### Live conversation

"Start conversation" in the helper's menu, or `⌃⌥L` (`VOICE_LIVE_HOTKEY`), starts a hands-free conversation: just talk, it talks back, and talking over it cuts it off. Press the key again, pick "End conversation", or close the small "Live conversation" panel to end it. No terminal and no browser: the panel shows the live voice page from the page server on this Mac, which joins a LiveKit room with the microphone. It needs the three live voice services (the LiveKit server, the worker and the page server) installed once with `pnpm --filter @assistant/voice-live run services:install`; `pnpm run doctor` shows them as "live: ...". See `packages/voice-live/README.md`.

- The wake phrase is off while a conversation is on and comes back on by itself when it ends, if it was on before. The push-to-talk key does nothing until the conversation ends.
- The panel loads only `http://127.0.0.1:7890` and gives the microphone to nothing else.
- It ends by itself after 5 minutes without speech (`VOICE_LIVE_IDLE_MINUTES`), so a forgotten panel does not keep the microphone open.
- If a service is down or the page reports nothing within 20 seconds, the panel closes and the status panel says what to run.

Build it and open it:

```
packages/voice/helper/build.sh
open packages/voice/helper/.build/PushToTalk.app
```

The first launch shows the macOS Microphone prompt. Rebuilding changes the app's signature, so macOS asks again after each rebuild. The hotkey uses no Accessibility or Input Monitoring permission.

Settings, read from `.env.local` at the repo root when it starts (real environment variables win):

| Name | Default | What it does |
| --- | --- | --- |
| `VOICE_HOTKEY` | `ctrl+opt+space` | The English key: hold it, speak, let go. For example `cmd+shift+k`. It needs at least one modifier. |
| `VOICE_HOTKEY_AR` | `ctrl+opt+a` | The Arabic key. If it is the same as another key of the helper, the Arabic key is off and `--check` says so. |
| `VOICE_HOTKEY_TR` | `ctrl+opt+t` | The Turkish key, same rule. A language whose on-device dictation model is missing turns off only its own key. |
| `VOICE_PROCESSING` | `on` | Apple's voice processing (echo and noise removal) on the hotkey's microphone. `off` turns it off. |
| `VOICE_SHORT_FORM` | `off` | `on` sets `.shortForm` on the hotkey's recogniser. With it on the recogniser never finalises and there are no live words, so every spoken approval is held back. Leave it off. |
| `VOICE_ONSET_CHECK` | `on` | Holds back an approval when I was already speaking in the first 150 ms of the press (the start was probably clipped), and also when the start could not be measured (no live tap, a press shorter than the window, or the microphone gave no sound in time). `off` switches both off. |
| `VOICE_ONSET_DB` | `-30` | The peak level, from -60 to 0 dBFS, that counts as speech in those first 150 ms. An unmeasured starting point: tune it from the per-press levels in the log (the `log show` line `--check` prints). |
| `VOCABULARY_REPOS_DIR` | `~/Developer/repos` | Read by the brain, not the helper. The folder whose repo names go into `data/vocabulary.json`. |
| `VOCABULARY_PR_AUTHORS` | none | Read by the brain. Extra GitHub logins, comma-separated, whose open PR titles may feed the vocabulary besides mine. Bots never count. |
| `VOICE_LIVE_HOTKEY` | `ctrl+opt+l` | Starts and ends a live conversation. It cannot be the push-to-talk key; the menu item works either way. |
| `VOICE_LIVE_IDLE_MINUTES` | `5` | A live conversation ends by itself after this many minutes without speech. 1 to 120; there is no "never". |
| `BRAIN_LOCAL_TOKEN` | none | How the helper signs in to the brain as me. Read at start, never stored in the app. |
| `BRAIN_PORT` | `8787` | The brain's port. |
| `VOICE_WAKE` | `off` | `on` makes the helper start out listening for the wake phrase. The menu item's saved choice overrides it. |
| `VOICE_WAKE_TOOLS` | `web_search,web_fetch` | The tools a question asked with the wake phrase may use and still have its answer read out. Comma-separated tool names; an entry ending in `_` or `*` is a prefix, so `web_search,web_fetch,calendar_` adds the calendar. **Anything on this list can be heard by anyone who says the phrase**, including a video or a call on your speakers, so only add tools whose answers you are happy for the room to hear. |
| `VOICE_WAKE_PHRASE` | `hey habibi` | The wake phrase. The recognisers spell "Habibi" several ways (habeebi, habiby, حبيبي) and all of them count. "Habibi" on its own, or "ya habibi", never wakes it; only "hey" followed by the name does. "Hey habibi" is still everyday speech, so it can wake by accident; set something rarer (such as `hey kagu`) if it does. `hey bro` still works if set here. |
| `VOICE_HUD` | `on` | The floating status panel. `off` leaves only the menu bar icon. |
| `VOICE_SOUNDS` | `on` | The short sounds when listening starts and stops. `off` silences them. |
| `VOICE_EN`, `VOICE_AR`, `VOICE_TR` | `Jamie`, `Majed`, `Yelda` | The voice for each language, for the Mac helper, the phone path and the live conversation (the brain and the live voice worker read the same settings). The Premium version of the voice is used if downloaded, then Enhanced, then compact; a voice that is not installed at all falls back to Samantha (English) or the system voice. A full voice identifier also works. `pnpm run doctor` warns when a Premium version is missing. |
| `VOICE_APPLE_MODE` | `all` | Applies to the wake phrase only; the hotkey has one key per language now. `all`: Apple's older recognisers need English, Arabic and Turkish all on-device, the most confident wins. `english`: English only, with Apple's newer speech engine on macOS 26 (`SpeechAnalyzer` with `DictationTranscriber`, the model system dictation uses; its English model is downloaded at launch if missing, and the older recogniser is used until it is there). Its answer is used only when it is final, has at least 3 words and averages at least `VOICE_APPLE_MIN_CONFIDENCE`; otherwise you are asked to say it again. |
| `VOICE_APPLE_MIN_CONFIDENCE` | `0.5` | Wake phrase only. The average word confidence English-only mode needs, from 0.5 to 1 (anything else is ignored and the default used; `push-to-talk --check` says so). Messages of 12 words or more need 0.4. No single word decides. Measured 11 Dec: English, even headset-quality or accented, averaged 0.64 to 0.88; Turkish and Arabic heard as English averaged 0.13 to 0.25. Raise it if Arabic or Turkish speech is ever taken as English. `all` mode keeps its own 0.45. |
| `WHISPER_SERVER` | `whisper-server` | whisper.cpp's server, started on the first backup question and kept running so the model stays loaded. If it is missing, `whisper-cli` is used as before. |
| `VOICE_ACCESS` | `owner` | Who may use the voice endpoints: `owner` (only me) or `admin` (every Kagu OS admin, same as chat). Uploads are run through ffmpeg on this Mac, so it stays `owner` unless there is a reason. |

Checks that need no microphone:

```
packages/voice/helper/.build/PushToTalk.app/Contents/MacOS/push-to-talk --check
packages/voice/helper/.build/PushToTalk.app/Contents/MacOS/push-to-talk --ask question.m4a --out answer.m4a
```

`--check` prints the hotkey, whether the token was found and whether the brain is running, never the token. `--ask` sends a recorded question through the same calls the hotkey uses and prints how long each step took. `--demo` walks the status panel through its states. `--hear clip.m4a` prints what the on-device recogniser heard in a recording and whether it would wake (it refuses to run if recognition cannot happen on this Mac), and `--wake-test clip.m4a` plays a recording into the wake listener and reports whether it woke and what question it recorded. Run those two through the app so macOS applies the app's permissions: `open -n -a PushToTalk.app --args --hear clip.m4a --out heard.txt`.

It does not start at login by itself. To do that, add `PushToTalk.app` under System Settings > General > Login Items.
