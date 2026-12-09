# Web tools

`web_search` through self-hosted SearXNG, and `web_fetch`. Both are read tools marked `egress` and `untrusted`: the gateway refuses them once a conversation has read private messages, and wraps their output as outside data.

**Wave:** 1 · **Model:** Sonnet 5.5 · **Effort:** Medium

**Done when:** Answers built from the web cite their links.

## Setup

SearXNG on `SEARXNG_URL` (default `http://127.0.0.1:8888`), with `json` listed under `search.formats` in its `settings.yml`. `pnpm run doctor` ("web: SearXNG") says which of the two is wrong.

## web_fetch limits

http(s) only; no credentials in the URL; localhost, `.local` and private, link-local and carrier-grade ranges are refused, checked again on every redirect (5 at most) and against every address the name resolves to. Text pages only, 2 MB read, 20,000 characters returned.

Known gap: the address is checked before the request, not pinned during it, so a DNS name that changes its answer between the two could still reach a local address. The egress rule and the draft gate limit the damage; pinning would need a custom dispatcher.
