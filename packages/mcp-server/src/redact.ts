/**
 * Strips keys, passwords and tokens from text before any model sees it.
 * Applied by the gateway to every tool result, so tools cannot forget.
 */
const PATTERNS: ReadonlyArray<readonly [name: string, pattern: RegExp]> = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  // JWTs, which covers Supabase anon, service role and session tokens
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g],
  ["api-key", /\b(?:sk|pk|rk)[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{20,}\b/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g],
  ["supabase-key", /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{16,}\b/g],
  ["google-key", /\bAIza[0-9A-Za-z_-]{30,}\b/g],
  ["google-oauth", /\bya29\.[0-9A-Za-z_-]{20,}\b/g],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ["bearer", /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g],
  // password: hunter2, api_key="...", "secret": "..." (the JSON-escaped forms too)
  [
    "assignment",
    /((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\\?["']?\s*[:=]\s*\\?["']?)([^\s"'\\,;}{]{6,})/gi,
  ],
  // credentials inside URLs: postgres://user:pass@host
  ["url-credentials", /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]{3,})@/gi],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [name, pattern] of PATTERNS) {
    if (name === "assignment") {
      out = out.replace(pattern, "$1[REDACTED]");
    } else if (name === "url-credentials") {
      out = out.replace(pattern, "$1[REDACTED]@");
    } else if (name === "bearer") {
      out = out.replace(pattern, "$1 [REDACTED]");
    } else {
      out = out.replace(pattern, `[REDACTED ${name}]`);
    }
  }
  return out;
}
