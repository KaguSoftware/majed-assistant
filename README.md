# majed-assistant

My personal AI assistant: calendar, mail, notes, Kagu OS, Teams, WhatsApp, coding tasks and voice,
running on my MacBook. Qwen3 30B-A3B Instruct answers by default, and the thinking 30B takes sums, date math and free-slot questions (Qwen3 8B is the backup: `QWEN_MODEL=qwen3:8b`); Claude Code takes over when I say "ask Claude"
and for coding tasks. Every action that leaves my hands waits for my approval.

- The plan: [docs/PLAN.md](docs/PLAN.md)
- Rules for Claude Code sessions: [CLAUDE.md](CLAUDE.md)

## Getting started

1. Turn on the commit hook once: `git config core.hooksPath .githooks`. It blocks co-author lines and AI trailers, so every commit stays yours alone.
2. Open this folder in Claude Code and ask "what's next?". It reads the build order and tells you which
   lanes can start, which run in parallel, and on which model and effort.
3. Wave 0 can start right away: the foundation, the eval set, the system prompt, and the open decisions
   at the end of the plan.

## Commands

- `pnpm install`: install everything
- `pnpm test`: all tests, with fakes; `pnpm test:safety` runs only the safety tests
- `pnpm typecheck`
- `pnpm run doctor`: checks each live dependency, one line each (`pnpm doctor` without `run` is pnpm's own command)
- `pnpm brain`: start the brain; see [apps/brain/README.md](apps/brain/README.md)

Adding tools in a lane: [packages/mcp-server/README.md](packages/mcp-server/README.md).

## Requirements

- macOS on Apple silicon, Node 22.13+, pnpm, Xcode command line tools (for the EventKit helper)
- [Ollama](https://ollama.com) with `qwen3:30b-a3b-instruct-2507-q4_K_M` and `qwen3:30b-a3b` (about 18 GB each, loaded only while in use and never both at once), `qwen3:8b` as the backup, and `bge-m3`
- Claude Code, signed in
