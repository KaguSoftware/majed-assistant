# GitHub tools

`list_issues`, `list_prs` and `repo_summary` across KaguSoftware, plus my own repos when asked. Read only: the client can only send GET requests to api.github.com, and only for repos owned by KaguSoftware or by me. Issue and PR text is untrusted, so the gateway wraps it as data.

**Wave:** 1 · **Model:** Opus 5.5 · **Effort:** High

**Done when:** Issue and PR counts match GitHub.

## Tools

| Tool | What it returns |
| --- | --- |
| list_issues | Issues only, never PRs, in one repo or across a scope. `total` is GitHub's exact count |
| list_prs | Pull requests, with draft status, in one repo or across a scope |
| repo_summary | Description, default branch, last push, exact open issue and PR counts, latest commits and release |

- `repo` takes `TouchPadel`, `owner/name`, a GitHub URL, or a loose name like `Sabrina Tourism`. When the name exists in both, KaguSoftware wins over my own repo.
- With no `repo`, `scope` is `kagusoftware` (default), `mine` or `all`.
- Counts come from the search API's `total_count`. GitHub's `open_issues_count` counts PRs as issues, so it is not used.

## Token

In this order: the Keychain entry `github_token` (service `majed-assistant`), then `GITHUB_TOKEN`, then `gh auth token`. Best is a fine-grained, read-only token for KaguSoftware and my repos (Issues, Pull requests, Contents, Metadata: read). The `gh` token works too, but it can write; the tools still only send GET.

`pnpm run doctor` shows `github: token`.
