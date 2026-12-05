# majed-assistant

My personal AI assistant: calendar, mail, notes, Kagu OS, Teams, WhatsApp, coding tasks and voice,
running on my MacBook. Qwen3 8B answers by default; Claude Code takes over when I say "ask Claude"
and for coding tasks. Every action that leaves my hands waits for my approval.

- The plan: [docs/PLAN.md](docs/PLAN.md)
- Rules for Claude Code sessions: [CLAUDE.md](CLAUDE.md)

## Getting started

1. Turn on the commit hook once: `git config core.hooksPath .githooks`. It blocks co-author lines and AI trailers, so every commit stays yours alone.
2. Open this folder in Claude Code and ask "what's next?". It reads the build order and tells you which
   lanes can start, which run in parallel, and on which model and effort.
3. Wave 0 can start right away: the foundation, the eval set, the system prompt, and the open decisions
   at the end of the plan.

## Requirements

- macOS on Apple silicon, Node 22+, pnpm, Xcode command line tools (for the EventKit helper)
- [Ollama](https://ollama.com) with `qwen3:8b` and `bge-m3`
- Claude Code, signed in
