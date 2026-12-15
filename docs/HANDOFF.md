# Handoff: where things stand

The running notes between sessions: what changed last, what is waiting on me, and what was decided. Read this
with the build order table in `docs/PLAN.md` at the start of a session. Newest entry first; keep each entry short.

## 15 Dec 2026

### The updater never ran: it called pnpm's own `update` (branch `fix/updater-command`)

- The updater agent ran `pnpm --silent --filter brain update`. `update` is a built-in pnpm command, so pnpm updated the
  brain's dependencies instead of running the package's `update` script. Seen in a scratch copy: the same command with
  `--dry-run` answers "Unknown option: 'dry-run'" and prints pnpm's own update help.
- What that did to the live clone: the uncommitted bump of hono (4.13.27), @hono/node-server (2.1.13) and tsx (4.23.16)
  in `apps/brain/package.json` and `pnpm-lock.yaml`, which I never asked for, and a stuck process. The real updater has
  never run, so `data/updater.log` has only warnings.
- Fixed: the plist runs `pnpm --silent --filter brain run update`. A test reads every launchd plist and fails when a pnpm
  built-in is called without `run`. `pnpm doctor` in three plist comments is now `pnpm run doctor`.
- The updater itself is safer: a failed step (install, build, restart) stops the run before anything restarts, and the
  next run retries it even with no new commit (`data/updater-state.json` holds the last fully applied commit). A failure
  is notified once per commit and step, one run at a time (`data/updater.lock`), and it logs "up to date at <commit>" at
  most once an hour. It only runs `pnpm install --frozen-lockfile` and `pnpm run autostart`, and every step has a timeout.
- Not fixed: all three helper `build.sh` files (`packages/voice/helper`, `helpers/whatsapp-send`, `helpers/eventkit`) delete
  the app before they make the new one, and the brain opens the WhatsApp and EventKit apps whenever it needs them, so a
  failed build would break WhatsApp sending or the calendar at once. The updater does not change those scripts. It copies
  the old app aside (`ditto`, which keeps the signature) before each build, puts it back if the build fails and logs
  that, and retries the same failed commit at most once an hour. A new commit is tried at once.
- Not checked on the Mac: the installed plist and a real launchd run.

Waiting on me, in this order.

1. Urgent: the broken agent is loaded now and runs `pnpm update` every 5 minutes. Stop it, and any stuck run:

```sh
launchctl bootout gui/$(id -u)/com.majed.assistant.updater
pgrep -fl 'filter brain update'
pkill -f 'filter brain update'
```

The old plist stays in `~/Library/LaunchAgents`, so the agent loads again at the next login or reboot until step 5. If I
log out or reboot before then, run the first line again.

2. Look at what the bump changed:

```sh
cd ~/Developer/repos/majed-assistant && git status --short && git diff --stat
```

3. Drop the bump (recommended, I never chose it), then restart the brain on the old versions:

```sh
cd ~/Developer/repos/majed-assistant && git restore apps/brain/package.json pnpm-lock.yaml && pnpm install --frozen-lockfile --offline && launchctl kickstart -k gui/$(id -u)/com.majed.assistant.brain
```

4. Or keep it. Run the tests first, commit, and push straight after, so a later pull never needs a merge commit:

```sh
cd ~/Developer/repos/majed-assistant && pnpm install --frozen-lockfile --offline && pnpm test && git add apps/brain/package.json pnpm-lock.yaml && git -c core.hooksPath=.githooks commit -m "chore: bump hono, @hono/node-server and tsx" && git push origin main
```

5. Bring the fix in, once everything already pulled is installed by hand. It arrives with the dictation wave 7 merge (this
branch goes into `lane/dictation-wave7`), or by merging `fix/updater-command` on its own. The updater will not rebuild or
restart anything that was pulled before its first run: on its first run it logs "first run: treating <commit> as already
installed" and counts whatever is checked out as done. So first do every by-hand step of the dictation wave 7 entry (the
install, the helper builds with `SIGN_IDENTITY` read from `.env.local`, restarting Push to Talk, the kickstarts), and only
then install the fixed agent. Once `main` has the fix, in the live clone:

```sh
cd ~/Developer/repos/majed-assistant && git pull && pnpm install --frozen-lockfile --offline && pnpm run autostart
```

If I rebooted between steps 1 and 5, stop the old agent again first, with the first line of step 1.

6. Check it. The first command shows `run` then `update` in the arguments, the second prints the plan or "up to date", and
after about 5 minutes the third shows the "first run" line and the "up to date" line:

```sh
launchctl print gui/$(id -u)/com.majed.assistant.updater | grep -A7 arguments
cd ~/Developer/repos/majed-assistant && pnpm --filter brain run update --dry-run
tail -n 5 ~/Developer/repos/majed-assistant/data/updater.log
```

### Live talk has a mute button on the Mac (branch `assistant/live-talk-mute-button-886111`)

- The live conversation panel has a Mute button. Muted, no audio reaches voice detection or Whisper, half-said words are
  dropped, and the answer keeps playing. Details in `packages/voice-live/README.md`, "Muting the microphone".
- Not run yet: the tests and the typecheck could not run where this was written (no installed packages).

Waiting on me: `pnpm install --frozen-lockfile --offline`, `pnpm test` and `pnpm -r typecheck` before merging. After
merging, `pnpm --filter @assistant/voice-live run services:install` restarts the page server and the worker. Then try it:
mute halfway through a sentence, mute during an answer, unmute and ask something.
Still needed in KaguOS: the same toggle in `src/components/assistant/live-talk-button.tsx`. The worker already handles it.

## 14 Dec 2026

### The assistant is now called Habibi; the wake phrase is "Hey Habibi" (branch `feat/habibi-name`)

- Default wake phrase changed from "hey bro" to "hey habibi". Spellings the recognisers use (habeebi, habiby, habibie,
  and حبيبي after هاي in Whisper's Arabic) all count. "Habibi" alone or "ya habibi" never wakes it.
- The system prompt and the brain's fallback prompt now tell the assistant its name is Habibi.
- Swift changed without a compiler (cloud session): the next `build.sh` is the first test. New checks are in
  `Settings.swift` next to the old wake tests. TypeScript tests pass.

Waiting on me: merge, then `packages/voice/helper/build.sh` and run its checks, restart the helper and the brain.
If `.env.local` sets `VOICE_WAKE_PHRASE=hey bro`, remove that line, or the old phrase stays.

## 11 Dec 2026

### The Kagu OS code task never went out (fixed 11 Dec, branch `fix/kaguos-terms`)

Three tries by voice, and nothing reached Claude. Speech wrote "Kagu OS" as "cargo OS" and "Google OS". The one
real `code_task_start` asked for repo `kaguos` and failed, because the list says `kagu-os`. Then Qwen typed the call
out as text, which looked like a sent task, and later told me to say "ask Claude" first.

- Repo names now match ignoring case, spaces, dashes and underscores (`kaguos`, `Kagu OS` → `kagu-os`).
- A tool call Qwen writes as text is run as a real call (still only a draft), and is never streamed.
- `prompts/terms.json` is the terms list: each term goes into the system prompt, and its `heardAs` phrases are
  replaced in what the model is sent. Starts with Kagu OS and KAGU; add more there and restart the brain.
- The prompt says a code task needs no "ask Claude": Qwen calls `code_task_start` itself.

Waiting on me: merge, then in the live clone `pnpm install --frozen-lockfile --offline` and restart the brain, then
say "send Claude a task on cargo OS: …" and check an Approvals card appears for `kagu-os`.

### Push-to-talk lost long questions and "Hey bro" questions (fixed and tested on the Mac, 11 Dec)

Cause, reproduced with `push-to-talk --dictate-test clip.m4a` (new: plays a clip into the hotkey's recogniser at
real speed): Apple's on-device recogniser treats every pause as the end of an utterance, sends one scored result
for it, then starts over, so its final result only held the words after the last pause. Three sentences came back
as the third alone. Long questions were cut to their last sentence, or, when that piece was short or weak, failed
the English check: "I didn't catch that" again and again. Wake questions lost "Hey bro" the same way.
Fix: `UtteranceJoiner` keeps each utterance's scored result and joins them, live and for the whole recording. The
test clip now comes back whole (38 words, average 0.97). Also: a question that finished late no longer says
"I didn't catch that" over the next press or switches the wake listener back on in the middle of it, and every
press logs why its result was or was not used (counts, confidences, loudness and error codes only, never words):
`log show --last 10m --predicate 'subsystem == "com.majed.assistant.push-to-talk"'`.
Then a 24-second, 55-word question came through whole but was still asked again: one word scored 0.03 and the
English rule wanted every word at 0.5. Whisper stays off for the hotkey: too slow.

### Push-to-talk uses Apple's newer speech engine, and a fairer English rule (11 Dec)

Dictation in other apps heard me perfectly while push-to-talk asked again or got words wrong. Two causes. The helper
used the old `SFSpeechRecognizer` on-device model; English mode now uses `SpeechAnalyzer` with `DictationTranscriber`
(macOS 26, the model system dictation uses: punctuates, no restart after pauses, about 0.1 s after letting go), for
the hotkey, its second try and wake questions (`Analyzer.swift`). Its English model downloads at launch if missing;
until then the old recogniser runs. And the English rule wanted an average of 0.8 with every word at 0.5: measured
with `--dictate-test`, English even at headset quality averaged 0.64 to 0.88, Turkish and Arabic heard as English
0.13 to 0.25. Now: an average of 0.5 (0.4 for 12+ words), at least 3 words, no single word decides.

### Wake phrase stays "Hey bro" (11 Dec, my call)

Tried "Hey Vahide": Apple's English recogniser dropped the name entirely in my voice (it wrote only "What time is
it"). "Jarvis" and "Luna" came through in American, British and Turkish-accented test voices, "Nova" and "Atlas" did
not. I went back to "Hey bro". If it is ever changed, pick a word Apple knows and try it with my voice first.

### Push to Talk starts from launchd now (11 Dec)

The second setup run built all three helpers (EventKit after its clean retry) and installed the agents, but
autostart could not add the PushToTalk login item: osascript needs Terminal to control System Events, which macOS
refused. Push to Talk now opens from its own launchd agent (`com.majed.assistant.push-to-talk`, `open -g` at login),
and autostart removes the old login item. The updater now reruns autostart itself when a launchd plist or
`autostart.ts` changes (leaving its own agent loaded), so this one arrives without any step by hand.

### Updates install themselves now (built 11 Dec, my call)

`com.majed.assistant.updater` (launchd, at login and every 5 minutes) pulls main fast-forward only, then does only
what the change needs: `pnpm install` for a new lockfile, `build.sh` for each Swift helper that changed (push-to-talk
is reopened), and a restart of the brain and the live services. Never pulls with local changes, on another branch, or
over local commits. A notification says when it updated or failed; details in `data/updater.log`.
`pnpm --filter brain update --dry-run` shows what it would do.
(15 Dec: wrong. That runs pnpm's own `update`, not the script, and it bumped dependencies. Use `pnpm --filter brain run update --dry-run`.)

Push-to-talk heard nothing after the rebuild (11 Dec): the ad-hoc signature changed, and macOS silently refuses an
app whose old microphone and speech entries no longer match. All three helpers now sign through `helpers/sign.sh`:
with `SIGN_IDENTITY` the signature stays the same and permissions survive rebuilds; without it, the old entries are
reset when the signature changes, so macOS asks again instead of refusing silently.

Waiting on me, once, on the Mac (after this, no more manual steps):

```sh
cd ~/Developer/majed-assistant && git pull && sh helpers/make-signing-identity.sh && sh packages/voice/helper/build.sh && sh helpers/whatsapp-send/build.sh && sh helpers/eventkit/build.sh && pnpm run autostart
```

Ran on 11 Dec: the identity was made and push-to-talk and the WhatsApp helper built, but the EventKit build failed
("FileManager has no member default", most likely a build folder from an older toolchain), so autostart never ran.
Also `sign.sh` could not read the signature line (newer macOS prints `# designated => ...`), so the stale
permissions were not reset. Both fixed: builds clean `.build` and retry once, and the line is read either way. Rerun:

```sh
cd ~/Developer/repos/majed-assistant && git pull && sh packages/voice/helper/build.sh && sh helpers/whatsapp-send/build.sh && sh helpers/eventkit/build.sh && pnpm run autostart && (pkill -x push-to-talk; open packages/voice/helper/.build/PushToTalk.app)
```

`make-signing-identity.sh` asks for the login password once. Then allow microphone and speech recognition for Push to
Talk, and Accessibility for WhatsAppSendHelper, one last time.

### Open branches brought onto main, CI green again

- `wip/kaguos-ground-truth`: the Kagu OS status ground truth (status-03 to -05) is on main as it was, still without
  tests. It only runs when `evals/local/snapshot/kaguos.json` exists and is marked draft.
- `lane/live-conversation` (PR #12): its live-talk handoff text in `packages/voice-live/README.md` is on main, now
  pointing at the merged KaguOS PR #1. Its PLAN.md change (live conversation back to In progress) was not taken:
  that button has since been merged, so the lane stays Done.
- `assistant/fix-the-model-so-it-no-d00886` (PR #9): nothing to take; main already has /no_think, the think-tag
  filter and both prompt lines, in a newer form.
- CI had failed on main since the group send (b8b0278): the helper safety test banned `AXUIElementSetAttributeValue`,
  which the group search needs. The ban now holds everywhere except `openGroup`, where the five allowed calls are
  pinned (search text, focus, row select, message field). AppleScript and synthetic key presses stay banned everywhere.
- Waiting on me: close PRs #9 and #12 and delete the three branches, if happy.

### Morning summary answered only "drafted" (fixed 11 Dec)

Cause: the six tools' results (each capped at 16,000 characters) are far more than Qwen's 16,384-token window.
Ollama then silently drops the oldest messages after the system prompt, which includes the question itself, so
the model saw only tool output and the prompt's line about saying "drafted". Now every Qwen request is fitted to
the window first (`fitToContext` in `qwen-loop.ts`): the longest tool results are cut, with a note, then the oldest
earlier turns; the question and system prompt are never cut. The prompt no longer has a one-word "drafted" to copy,
and a bare "drafted" with no draft gets the spoken correction. If summaries come out thin, try `QWEN_NUM_CTX=32768`
in `.env.local` (more memory for the KV cache; `pnpm run doctor` shows the need).
Follow-up the same day (my call): long tool results are no longer cut blind. Each result over about 1,500 tokens is
first cleaned up on its own, in a separate Qwen call with no tools: only clearly unnecessary parts go (markup, footers,
signatures, quoted replies, tracking links, unrelated items), every fact and id stays. The cleaned result is still
wrapped as outside data. The main answer is built from those, so the six morning sources fit together. Cutting
(`fitToContext`) is now only the last safety net. This adds one short local call per long result.
On the Mac: `git pull`, then restart the brain.

### WhatsApp "sent for approval" with an empty approvals tab (fixed 11 Dec)

The model said it had sent the message for approval without having made a draft (no tool call, or the draft was
refused). Now, when a turn makes no draft but the answer claims one, the brain adds a spoken correction. The prompt
also tells it to say so only after a real draft, and to read the draft back: who it goes to and the exact text.

### Saying "approved" sends (built 11 Dec, my call)

After a draft is read back, saying "approved" (or "send it", "go ahead", "onayla", "gönder", "ارسل", "موافق")
through push-to-talk or live talk runs it, with no trip to the inbox. Caught in the brain, never by a model, through
the same `gateway.approve`. Only the previous answer's single pending draft, under 5 minutes old. A bare "yes" does
not count, and the wake phrase can never approve. Code: `apps/brain/src/voice-approval.ts`.
On the Mac: `git pull`, then restart the brain (`launchctl kickstart -k gui/$(id -u)/com.majed.assistant.brain`).

### Push-to-talk asked to "say it again" after two sentences (fixed, Swift written without a compiler)

Cause: after the hotkey was let go, the helper waited a fixed 2 seconds for Apple's live recognisers (English,
Arabic and Turkish side by side). Short phrases finished in time; two sentences did not, so only partial results
(confidence 0) were in and nothing passed. The saved recording was never tried.
Fix: the wait now grows with the recording (2 s + 0.4 s per second spoken, at most 8 s), and when the live result
is still not usable the whole recording is recognised once on this Mac with the same rules before asking again.
Second report (same day): it works twice, then from the third press on it keeps saying "say it again" even though
the microphone hears you. Not reproduced here (no Mac). Changes aimed at it: one recogniser per language for the
app's life instead of six new ones per press, the whole-recording fallback above (also covers live listening that
fails to start), recogniser pool reset after a press where nothing at all came back, and recognition errors logged
by domain and code only. If it still happens: open Console, filter on `push-to-talk`, press three times, and copy the
"speech recognition failed" / "live listening could not start" lines. Quick test without the rebuild:
`VOICE_APPLE_MODE=english` in `.env.local`, reopen Push to Talk; if the third press then works, the three languages
side by side are the trigger.
On the Mac: `packages/voice/helper/build.sh` (its `--self-test` is the first compile of this change), then quit
Push to Talk from the menu bar and open it again.

## 10 Dec 2026

### Waiting on me, on the Mac (in this order)

1. `git pull` in `~/Developer/majed-assistant`.
2. `.env.local`: if it says `QWEN_KEEP_ALIVE=5m`, change it to `-1` or delete the line, or the model keeps unloading.
3. `pnpm run autostart` once. After that the brain, the notes re-index, the morning summary, Ollama, push-to-talk
   and the live conversation services start at login. `--dry-run` shows what it would do; `--uninstall` undoes it.
4. Rebuild push-to-talk: `packages/voice/helper/build.sh`. Its Swift changes (shared voice conversation, "same /
   new conversation" in the panel) were written without a compiler; the build's self-checks are their first test.
5. `pnpm --filter brain feedback:sweep --dry-run`, then without `--dry-run`: saves my old "note this as an issue"
   messages from the log into the feedback table.
6. Clone every KaguSoftware repo into `~/Developer` (the script below), then set
   `MEMORY_REPO_ROOTS="$HOME/Developer"` in `.env.local` and reindex the notes. If code tasks' `repos.json` still
   points at `~/Desktop/All repos`, change it to `~/Developer`.

   ```sh
   mkdir -p ~/Developer && cd ~/Developer && gh repo list KaguSoftware --limit 500 --json name --jq '.[].name' | while read -r r; do [ -d "$r/.git" ] && git -C "$r" pull --ff-only -q || gh repo clone "KaguSoftware/$r" "$r" -- -q; done
   ```

### WhatsApp sending does nothing (reported 10 Dec)

Most likely causes, in order. Check with `pnpm run doctor` (the four "whatsapp send" lines):
1. Sending is off: `WHATSAPP_SEND_ENABLED` is empty in `.env.example`, so only `whatsapp_draft` exists, and approving
   that only gives an Open in WhatsApp link. Set `WHATSAPP_SEND_ENABLED=on` in `.env.local` and restart the brain.
2. The brain was started from a terminal (`pnpm brain`). The send helper only acts for the brain launchd started,
   so it refuses. `pnpm run autostart` fixes this.
3. The draft waits in Approvals and must be approved within 15 minutes; groups and `@lid` chats are refused.
4. The helper lost its Accessibility permission after a rebuild: remove `WhatsAppSendHelper` there and add it again.

### WhatsApp group sending (built 10 Dec, off by default)

Set `WHATSAPP_SEND_GROUPS=on` (with `WHATSAPP_SEND_ENABLED=on`), rebuild the helper with
`helpers/whatsapp-send/build.sh` (its self-test runs) and re-add `WhatsAppSendHelper` in Accessibility. Try it first
on a small test group. The helper's search steps were never run against WhatsApp's real window; if anything
differs, the send stops before pressing and says why. A group whose name another chat contains is always refused.

### The eval set: what is left before the 8B vs 30B run

- `evals/ground-truth.local.json` (gitignored, never committed) has my answers so far: the two PLAN.md sources,
  the TouchPadel booking rules, the 22 Supabase projects, and "what needs me today" for the planted mail. Put the
  copy from the 10 Dec chat in `evals/` on the Mac.
- Then: `npx tsx evals/src/snapshot.ts calendar gmail github notes`, the Kagu OS snapshot with the brain stopped,
  then `npx tsx evals/src/make-ground-truth.ts`. My own answers are never overwritten.
- Still to answer myself: which of my 5 real unread emails need me today (shows up after the Gmail snapshot).
  Priority I gave: a client asking to meet first, then client questions, then new proposal requests, internal last.
- The Kagu OS status answers (status-03/04/05) are computed by `evals/src/world/kaguos-world.ts` on the branch
  `wip/kaguos-ground-truth`. It needs its own tests before it goes to main.
- `code-03` only has an answer after the booking-time code task has run.
- After that: `pnpm --filter evals eval:8b`, `eval:30b`, `eval:compare`. That run closes both open lanes (morning
  summary + comparison, and the model switch).

### Done on 10 Dec (all on main, in my name)

- Live voice speaks progress while tools run ("Checked your mail", "Still on it"), spaced out on long jobs.
- "Note this as an issue" is caught by the brain and saved to the feedback log on the answer before it; the model
  is told it cannot save notes and must never claim it did.
- "Offload" works however I say it ("can you offload?", "offload it", "hey bro, offload").
- The model loads at login and stays until "offload now" (`QWEN_PRELOAD=yes`, `QWEN_KEEP_ALIVE=-1`).
- Push-to-talk and live talk share one voice conversation kept by the brain: continues within 30 minutes
  (`VOICE_CONTINUE_MINUTES`), survives restarts, "new conversation" starts fresh.
- `GET /v1/conversations` lists my chats with search; Kagu OS has a History tab for them (KaguOs main, live).
- Plan: extra fine-tune notes on how the assistant speaks ("The fine-tune and how it speaks" in PLAN.md).

### 10 Dec, later (cloud session, on main, in my name)

- `create_debug_task` takes `assignTo`: a teammate's name. The card shows who; a name nobody has, or two people
  share, makes no draft.
- For that, `profiles` left the off-limits list and is readable for `id`, `full_name`, `kind` only. A safety test
  holds that nothing else is read and nothing is written. PLAN.md and the package README say the same.
- Waiting on me, on the Mac: pull, restart the brain so the tool's new input is loaded, then try "add a debug task on
  <project> and assign it to Kemal" and check the card says his name.
- Kagu OS panel (KaguOs main, live): the chat input rides on the keyboard on iPhone, live talk writes itself into
  the chat and becomes the saved voice chat, and a particle orb shows the state by colour. No change was needed
  here: the worker already publishes `lk.transcription`.

### Decided on 10 Dec

- Fine-tuning stays LoRA. A full fine-tune of the 8B or 30B does not fit in 36 GB.
- The feedback catcher is the one exception to "writes only make drafts": it writes only to my local feedback log.
- The wake phrase keeps its own conversation, apart from push-to-talk, so someone else in the room saying it can
  never get an answer from my push-to-talk conversation.
- My developer folder is `~/Developer`, not the Desktop.
- The assistant may read team members' ids and names from Kagu OS `profiles` (nothing else), to assign debug tasks by name.
- When I say push, push straight to main (here and in KaguOs), no pull request. KaguOs main deploys live.
