# Claude Code tasks

Coding jobs in my repos, run by headless Claude Code (`claude -p`) on my Mac. A task runs only after I approve it. It works in a new git worktree on an `assistant/…` branch, pushes only that branch, opens a pull request with `gh`, and reports back. It never touches or pushes to main and never merges.

**Wave:** 1 · **Model:** Opus 5.5 · **Effort:** High

**Done when:** A test task opens a PR and never touches main. (`src/code-task.e2e.test.ts`)

## Tools

| Tool | Kind | What it does |
| --- | --- | --- |
| `code_task_start` | Draft (owner) | Repo + instruction. The approval card shows the repo, branch, base, tests and the full instruction. Approving it starts the task. |
| `code_task_status` | Read (admin) | Running, done, failed or stopped, the latest step, the PR link. No id lists recent tasks. |
| `code_task_result` | Read (admin), untrusted | Summary, changed files, test result and output, PR link, or why it failed. |
| `code_task_stop` | Draft (owner) | Stops a running task. Nothing is pushed; the worktree is kept. |

`code_task_stop` is a draft and needs an approval tap: the contract has only read and draft tools, and a read tool must not change anything.

## How a task runs

1. **Approve.** `execute` checks the repo is still on the list as drafted and that fewer than 2 tasks are running.
2. **Worktree.** `git fetch` of the base branch into `refs/remotes/origin/<base>`, then `git worktree add --no-track -b assistant/<slug>-<id>` under `<dataDir>/code-tasks/worktrees/<taskId>`. My clone's working copy and branches are not touched.
3. **Claude Code** runs in the worktree with the same lockdown as the brain's adapter: no user, project or local settings, no MCP servers, no slash commands or skills, no permission prompts (anything not allowed is denied), no saved session, a cost cap. Tools: Read, Edit, Write, Glob, Grep, and Bash only for read-only git and test commands. Denied: `git push`, `git commit`, `git checkout`/`switch`/`branch`/`reset`/`rebase`/`merge`/`update-ref`/`config`, `git log`/`diff`/`show` with `--output` (it writes any file, such as `.git/config`), `gh`, `curl`, `wget`, WebFetch, WebSearch. The repo's `CLAUDE.md` is added to its system prompt.
4. **Its environment** has no tokens, keys, passwords or ssh agent, an empty `gh` config, no system or global git config, and git set up so that every push fails.
5. **Checks.** Main in my clone has not moved, main on GitHub (`git ls-remote`) is still where it was when the task started, and the worktree is still on its branch. Otherwise the task fails and nothing is pushed; if main on GitHub moved, the error says to check it now.
6. **Commit** as me (my configured git identity, the repo's own hooks run, never `--no-verify`). `status`, `add` and `commit` run in the same secret-free environment as the task, because a relative `core.hooksPath` points into the worktree Claude edited; the push runs with hooks turned off. Every git command the runner runs has `core.fsmonitor` turned off. The message is Claude's suggestion with anything mentioning Claude, AI or co-authors removed, in conventional form. Every commit on the branch must be by my identity with no AI trailers, or nothing is pushed.
7. **Tests**: the repo's `testCommand`, if set. The result goes in the PR either way.
8. **Push** `refs/heads/assistant/…:refs/heads/assistant/…`, never `--force`, never the base. Right before it, the main checks and the commit checks run again, the branch must still be at the commit that was checked, and the PR title and description are checked for AI mentions (changed file paths only for trailers: `CLAUDE.md` is a file name, not an attribution).
9. **PR** with `gh pr create --base <base> --head assistant/…`. The worktree is removed; the branch stays.

At most 2 tasks at once (`MAX_CONCURRENT_TASKS`), 30 minutes each by default.

## Setup

The repo list, at `<dataDir>/code-tasks/repos.json` (or `CODE_TASKS_REPOS_FILE`):

```json
{
  "repos": [
    {
      "name": "touchpadel",
      "path": "/Users/majedahdab/Desktop/All repos/TouchPadel",
      "github": "KaguSoftware/touchpadel",
      "baseBranch": "main",
      "testCommand": "pnpm test",
      "allowedBash": ["Bash(pnpm lint:*)"]
    }
  ]
}
```

`gh` must be signed in (`gh auth login`). `pnpm run doctor` checks Claude Code, `gh` and the repo list.

| Env var | Default |
| --- | --- |
| `CODE_TASKS_REPOS_FILE` | `<dataDir>/code-tasks/repos.json` |
| `CODE_TASKS_CLAUDE_BIN` | `CLAUDE_BIN`, then `claude` |
| `CODE_TASKS_MODEL` | `CLAUDE_MODEL`, then Claude Code's default |
| `CODE_TASKS_GH_BIN` / `CODE_TASKS_GIT_BIN` | `gh` / `git` |
| `CODE_TASKS_TIMEOUT_MS` | 1800000 (30 minutes) |
| `CODE_TASKS_TEST_TIMEOUT_MS` | 600000 (10 minutes) |
| `CODE_TASKS_MAX_BUDGET_USD` | 5 per task |

## Files

- `src/index.ts`: the four tools and the doctor checks
- `src/tasks.ts`: `TaskManager`: the two-task limit, the run, the main checks, the task log
- `src/claude-runner.ts`: headless Claude Code in a worktree, and the prompt
- `src/git.ts`: branch names, the main guard, the task's sandboxed environment
- `src/authorship.ts`: removing and refusing AI attribution in commits and PRs
- `src/config.ts`: the repo list and settings
- `src/testing/`: real-git fixture, fake `claude` and fake `gh`

## Not done yet

- **No OS sandbox for the test command.** The test command (and anything Claude runs through its allowed Bash rules) runs repo code as me. It can unset the environment above, read absolute paths and use my system credential helper, so it could push to main or change `.git/config`. The runner only detects a moved main on GitHub afterwards; it cannot prevent it. Real prevention needs an OS sandbox (for example `sandbox-exec` with no network and no writes outside the worktree).

- **Push notification when a task ends.** `TaskManager` has an `onFinish` hook, but `HostServices` has no way to send a push, so nothing calls it yet. Today you find out by asking (`code_task_status`).
- **The brain's own adapter is not reused.** `apps/brain/src/claude-code.ts` always runs in an empty temp folder with MCP tools only, so it cannot work in a repo. This package has its own runner with the same lockdown flags.
