/**
 * Commits and pull requests are Majed's alone: no co-author lines, no AI or
 * tool trailers, no mention of Claude or AI. Text the model wrote (commit
 * message, PR title, summary) is scrubbed line by line, then checked again
 * before anything is committed or pushed.
 */

/** `mention` marks a bare name: refused in text, but not in a file path (see filePathProblems). */
const FORBIDDEN: ReadonlyArray<{ pattern: RegExp; label: string; mention?: true }> = [
  { pattern: /co-authored-by/i, label: "a Co-Authored-By line" },
  { pattern: /claude-session/i, label: "a Claude-Session line" },
  { pattern: /generated[ -](with|by)/i, label: "a 'Generated with' line" },
  { pattern: /assisted-by/i, label: "an Assisted-by line" },
  { pattern: /noreply@anthropic\.com/i, label: "an Anthropic address" },
  { pattern: /claude/i, label: "a mention of Claude", mention: true },
  { pattern: /anthropic/i, label: "a mention of Anthropic", mention: true },
  { pattern: /\bA\.?I\.?\b/, label: "a mention of AI", mention: true },
  { pattern: /\bLLM\b/i, label: "a mention of an LLM", mention: true },
  { pattern: /🤖/u, label: "a robot emoji" },
];

/** What is wrong with this text, if anything. Empty means it may go in a commit or PR. */
export function attributionProblems(text: string): string[] {
  return FORBIDDEN.filter(({ pattern }) => pattern.test(text)).map(({ label }) => label);
}

/**
 * What is wrong with a changed file's path in the PR's file list. A path that
 * only names a tool (CLAUDE.md, .claude/settings.json, src/claude-code.ts) is
 * the repo's own file, not an attribution, so only trailers, the Anthropic
 * address and the robot emoji are refused here.
 */
export function filePathProblems(filePath: string): string[] {
  return FORBIDDEN.filter(({ pattern, mention }) => !mention && pattern.test(filePath)).map(({ label }) => label);
}

/** Drops every line that breaks the rule. */
export function scrubAttribution(text: string): string {
  return text
    .split("\n")
    .filter((line) => attributionProblems(line).length === 0)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export class AuthorshipError extends Error {
  constructor(where: string, problems: string[]) {
    super(`The ${where} would break the authorship rules (${problems.join(", ")}), so nothing was pushed.`);
    this.name = "AuthorshipError";
  }
}

export function assertClean(where: string, text: string): void {
  const problems = attributionProblems(text);
  if (problems.length > 0) throw new AuthorshipError(where, problems);
}

const CONVENTIONAL = /^(feat|fix|chore|docs|refactor|test|perf|build|ci|style)(\([a-z0-9._/-]+\))?!?: \S/;

/**
 * A conventional, single-paragraph commit message with no trailers. Falls
 * back to `fallback` when the model's message is empty or unusable.
 */
export function commitMessage(proposed: string | undefined, fallback: string): string {
  const firstLine = (text: string): string => scrubAttribution(text).split("\n")[0]?.trim().slice(0, 100) ?? "";
  let subject = firstLine(proposed ?? "");
  if (!subject) subject = firstLine(fallback);
  if (!subject) subject = "update from code task";
  if (!CONVENTIONAL.test(subject)) subject = `chore: ${subject.replace(/^[a-z]+(\(.+\))?!?:\s*/i, "")}`;
  return subject;
}
