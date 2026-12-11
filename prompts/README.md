# System prompt

The system prompt about me: who I am, Kagu, BAU, how I write, my languages.

**Wave:** 0 · **Model:** Sonnet 5.5 drafts, I edit · **Effort:** Medium

**Done when:** Prompt checked in as prompts/system.md.

See docs/PLAN.md for the full spec.

## Terms

`prompts/terms.json` lists words I use that the models don't know or that speech-to-text gets wrong. Each one has
`term` (how it's written), `means` (one sentence), and optionally `heardAs` (what speech writes instead, replaced
in what the model is sent) and `repo` (its code-task repo). Only put phrases in `heardAs` that never mean anything
else. The brain reads the file at start, so restart it after an edit; `pnpm run doctor` says if the file is broken.
