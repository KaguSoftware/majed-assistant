# Gmail tools

Read and reply to mail on Majed's three Gmail accounts (`personal`, `bau`, `kagu`) over the Gmail API.

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** An approved reply sends; nothing sends without approval.

| Tool | Kind | Does |
| --- | --- | --- |
| `gmail_search_mail` | Read | Gmail search across all accounts (or one). Threads with sender, subject, snippet, unread flag. A broken account is listed under `problems`; the others still answer. |
| `gmail_read_thread` | Read | One thread in full, oldest first, text only (long messages cut at 6,000 characters). |
| `gmail_draft_reply` | Draft | The model writes only the body. Recipients, subject and threading headers come from the thread, so text inside an email cannot choose who gets the reply. `replyAll` adds the others on the thread. |

All three are owner-only and `private`. The two read tools are `untrusted` (the gateway wraps their output), and none is `egress`: the only hosts the package contacts are `oauth2.googleapis.com` and `gmail.googleapis.com`. Mail text is never logged.

## One-time setup

1. In Google Cloud Console, make a project, enable the **Gmail API**, and configure the OAuth consent screen.
2. Create an **OAuth client ID** of type **Desktop app**.
3. Add the client's id and secret to `.env.local` (gitignored):

   ```
   GOOGLE_OAUTH_CLIENT_ID=
   GOOGLE_OAUTH_CLIENT_SECRET=
   ```

4. Sign each account in. A browser opens; sign in with that account and approve **read and send** access (no broader scope is requested):

   ```sh
   pnpm --filter @assistant/tools-gmail run login personal
   pnpm --filter @assistant/tools-gmail run login bau
   pnpm --filter @assistant/tools-gmail run login kagu
   ```

   Refresh tokens go in the macOS Keychain (service `majed-assistant`, entries `gmail_refresh_token_<account>`). `pnpm run doctor` shows one `gmail: token (<account>)` line each and names the command to run when one fails.

Things that can bite:

- While the consent screen is in **Testing**, Google expires refresh tokens after 7 days. Publish it to **In production** (it stays unverified, which is fine for one user) or expect to sign in weekly.
- A university account (BAU) can block outside apps until its admin allows them. If sign-in says the app is blocked, the fallback is forwarding that mail to one of the other accounts.

## Tests

`pnpm --filter @assistant/tools-gmail test`; the safety tests alone with `test:safety`. They run against a fake Google (`src/fake-gmail.ts`), never a live account.
