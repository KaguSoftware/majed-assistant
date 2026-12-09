# Teams tools

`teams_activity`, `teams_assignments`, `teams_files` (read) and `teams_draft_message` (write, draft only) over Microsoft Graph, signed in as Majed's BAU account.

**Wave:** 2 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** Assignments and posts show up for a fixed week.

See docs/PLAN.md for the full spec.

## What needs no admin approval

The sign-in asks only for scopes users can consent to themselves: `Chat.Read`, `Calendars.Read`, `Mail.Read`, `Files.Read.All`, `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `User.Read`, `offline_access`.

`EduAssignments.*` and `ChannelMessage.Read.All` always need an admin, by Microsoft's rules. So:

| Tool | Reads from | Notes |
| --- | --- | --- |
| `teams_assignments` | The Outlook calendar (`Calendars.Read`). Teams adds every assignment as an event whose body starts "You have a Microsoft Teams assignment due…". | Repeats of the same assignment are listed once. |
| `teams_activity` | Chats (`Chat.Read`). Channel posts from `ChannelMessage.Read.All` if BAU approved it, otherwise from Teams' missed-activity mail (`Mail.Read`). | With the mail route the result says coverage is **partial** (mentions and notified posts only). One missing scope never fails the whole tool. |
| `teams_files` | `filesFolder` of each channel (`Files.Read.All` with the two ReadBasic scopes). | Current-term teams only unless `allTerms` is set. |
| `teams_draft_message` | Looks up the chat or channel by name. | Draft only. Posting needs `ChatMessage.Send` / `ChannelMessage.Send`, asked for only by `login --send`. |

Each data source sits behind a small interface in `src/sources.ts` and is chosen by the scopes the token really has, so if BAU IT approves more later it is a config change.

## Setup (Majed)

1. In the Entra portal, signed in as the BAU account: **App registrations → New registration**. Single tenant, no redirect URI. Under **Authentication**, turn on **Allow public client flows**.
2. Put the Application (client) ID and BAU's tenant id in `.env.local`:
   ```
   TEAMS_CLIENT_ID=
   TEAMS_TENANT_ID=
   ```
   Optional: `TEAMS_PROFESSORS` (comma-separated names, marks their posts), `TEAMS_TERM` (for example `26/27`), `ASSISTANT_TIMEZONE`.
3. Sign in. It prints a code to enter in the browser, saves only the refresh token in the Keychain, and prints one line per capability (works or blocked with the AADSTS or HTTP code):
   ```
   pnpm --filter @assistant/tools-teams run login
   ```
   Add `--channel-posts` to also ask for `ChannelMessage.Read.All` (the admin-approval outcome is recorded separately, then it signs in again without it). Add `--send` to allow approved drafts to post.
4. `pnpm run doctor` shows the app registration, the sign-in, and what the last sign-in found.

## Course files in notes

```
pnpm --filter @assistant/tools-teams run sync-files
```

Downloads this term's PDF and text files into `<data dir>/teams-files/<class>/<channel>/`. Add that folder to `MEMORY_COURSE_DIRS` and the memory package's nightly re-index ingests it as `course_file`. (Teams code does not write to the notes store itself: the ingest removes anything not in its folder list, so it has to be the only writer.) Office files are skipped until the memory package can read them.

## Privacy

All four tools are `private`, owner-only, and their read output is wrapped as untrusted. Message text goes only to Microsoft and the model; nothing is logged, and nothing goes to Supabase.
