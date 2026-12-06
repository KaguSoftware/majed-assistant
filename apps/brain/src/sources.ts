import type { ToolCallResult } from "@assistant/mcp-server";

/**
 * Sources the brain adds to an answer itself, so a citation never depends on a
 * small model remembering to write one. Reads the structured output of the
 * notes and web tools; ignores every other tool.
 */
export function sourcesFrom(result: ToolCallResult): string[] {
  if (!result.ok || result.kind !== "read") return [];
  const output = result.output as { results?: unknown } | null;
  if (!output || !Array.isArray(output.results)) return [];
  const out: string[] = [];
  for (const item of output.results as Array<Record<string, unknown>>) {
    if (result.tool === "memory_search_notes" && typeof item.citation === "string") {
      out.push(item.citation.replace(/\s+/g, " ").slice(0, 200));
    } else if (result.tool === "web_search" && typeof item.url === "string" && /^https?:\/\/\S+$/.test(item.url)) {
      out.push(item.url);
    }
  }
  return out;
}

/** The answer with a "Sources:" line for what the tools returned, at most five, each once. */
export function withSources(answer: string, sources: string[]): string {
  const unique = [...new Set(sources)].slice(0, 5);
  if (unique.length === 0) return answer;
  return `${answer}\n\nSources: ${unique.join("; ")}`;
}
