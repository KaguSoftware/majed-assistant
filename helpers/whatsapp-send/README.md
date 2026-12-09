# WhatsApp send helper

A small Swift app that does the screen steps of an approved WhatsApp send, and nothing else. It is the only program that needs the Accessibility permission for sending: node and the brain need none. Called from `packages/tools-whatsapp/src/ui.ts`.

## Build and allow

```sh
helpers/whatsapp-send/build.sh
open -W -a "$PWD/helpers/whatsapp-send/.build/WhatsAppSendHelper.app" --args request-access
```

`build.sh` builds the binary, runs its self-test, and wraps it in `.build/WhatsAppSendHelper.app`, signed ad hoc with the identifier `com.majed.assistant.whatsapp-send-helper`. The second command makes macOS show its Accessibility prompt; then switch `WhatsAppSendHelper` on in System Settings > Privacy & Security > Accessibility.

**After every rebuild, remove it and allow it again.** An ad-hoc signature changes with every build. The old entry stays listed and switched on, but no longer matches, so sends stop with "not trusted" while System Settings still shows it as on. Remove `WhatsAppSendHelper` with the minus button, then add it again and switch it on. Building with `SIGN_IDENTITY` set to a code-signing identity from the keychain keeps the permission across rebuilds.

If node (`/usr/local/bin/node`) is in the Accessibility list from the earlier setup, remove it: that grant reached every program node runs.

## How a send reaches it

The brain starts the app with `open`, so macOS checks the helper's own permission, whoever the caller is. Only an app whose bundle id is `com.majed.assistant.whatsapp-send-helper` is started.

For the three steps that touch WhatsApp (`read-screen`, `open-chat`, `press-send`), the helper gets only a draft id and a one-time code. They arrive through a FIFO, so they never touch the disk. With them, the helper asks the brain's send-step endpoint for that step's input:

- `open-chat`: the number and the text;
- `press-send`: the text, the checked header and the deadline;
- `read-screen`: nothing.

The endpoint is on 127.0.0.1 at port 8790, which is compiled in. The helper then posts its result back there; its answer file only ever holds `{"ok":true}` or a fixed error.

Before it says anything to that port, the helper checks who accepted its connection:

- It takes its own local port with `getsockname`.
- It finds the one process holding the TCP socket whose local port is 8790 and whose foreign port is that one, from the kernel's file tables (libproc, the same data `lsof` reads).
- That process must also be listening on the brain's API port, 8787 (compiled in; changing `BRAIN_PORT` makes sends stop).
- Its chain up to launchd's pid for the job `com.majed.assistant.brain` in this user's gui domain must be the launcher chain: node and sh processes only (by executable name, from `proc_pidpath`), at most 4 parent steps. launchd's pid comes from `/bin/launchctl` on the sealed system volume. On this Mac the real chain is node → node → node → launchd's pid.

Tools the brain starts for other work (Claude Code runs, test runs) are descendants of the brain, but neither serve its API port nor sit on the launcher chain, so they never qualify. If the brain isn't running under launchd, or any process of this user can't be read, the helper does nothing and answers `not_brain`.

Other users' processes can't be read by anyone but root, and are skipped. An unreadable process can never be the positive match the check needs.

The brain holds port 8790 from every start, with sending on or off. It takes the port again at each of its periodic doctor runs, and whenever a send starts, if it ever lost it; until it holds it, sends stop. `pnpm run doctor` never takes the port; it only reports who holds it.

The brain answers only:

- while sending is on (`WHATSAPP_SEND_ENABLED=on`);
- for a draft whose send it is running right now, after Majed approved it;
- for a code it minted for that one step: 32 random bytes, held in memory only, compared in constant time, used once to begin and once to report. The report must also carry a second key that only the begin answer held, so a program that read the code cannot report for the helper;
- within 30 seconds of the approval.

Anything else gets the same refusal, and the helper then does nothing.

## Commands

Errors are `{"error": CODE}` on stderr with exit code 1, where CODE is one fixed word (`not_trusted`, `not_running`, `no_app`, `bad_input`, `unknown_command`, `open_failed`, `press_failed`, `refused`, `not_brain`), never text from the input.

| Command | Needs a code | Does |
| --- | --- | --- |
| `status` | no | `installed`, `running`, `trusted`, and whether WhatsApp has a window (counted, never looked into). |
| `request-access` | no | Shows the macOS Accessibility prompt for this helper. |
| `read-screen` | yes | Reports to the brain what the front window shows: its title, the focused field and its text, and the headings, send buttons and chat-list signs in the pane around that field. |
| `open-chat` | yes | Opens the send's chat with its text typed in, through `whatsapp://send`, handed to WhatsApp itself. Never starts WhatsApp. |
| `press-send` | yes | Presses the pane's one send button only if the field is in the front window and holds exactly the send's text, the header is exactly the checked one, the pane holds no chat list, and the deadline has not passed (checked right before the press). |
| `self-test` | no | Checks its own rules with made-up facts: the listener decision, reading launchctl's answer, and that a request carrying a number or a text is refused. Touches nothing. |

## What it cannot do, and what this does not cover

- It acts only on the app with bundle id `net.whatsapp.WhatsApp`, found by that id. It never takes a process id, path, URL, number, text, header or deadline from whoever starts it.
- It has no generic click, key, typing or script command, and refuses any command not in the table.
- It never writes into WhatsApp's fields (the text arrives through WhatsApp's own `whatsapp://send` link), and never reads or writes WhatsApp's database.
- **What this covers:** the helper acts only for the brain that launchd started for `com.majed.assistant.brain`, and that brain answers only for a send it is running after Majed's approval, with sending on. So another program cannot send a WhatsApp, or read the screen, through the helper by posing as the brain on port 8790.
- **What it does not cover:** a program running as Majed can still do most of what the brain can, without the helper's help.
  - It can read `.env.local` and call the brain's approve API with the owner's token.
  - It can make launchd start a program of its choosing under the brain's label. It can do this by editing the brain's launchd plist, or without touching any file: `launchctl bootout` of the brain, then `launchctl submit -l com.majed.assistant.brain` with its own program.
  - It can drive WhatsApp in other ways it brings itself.
- **Turning sending off does not disarm the helper.** It stops the brain from offering or running sends, but the permission stays with the helper. The real safeguard while sends aren't being used is to switch `WhatsAppSendHelper` off in System Settings > Privacy & Security > Accessibility.
