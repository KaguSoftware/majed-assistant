import type { Ask } from "./run.js";

/** What the brain says when the model gave it nothing to show (qwen-loop.ts); that is not a summary. */
const NO_ANSWER = /^I couldn't put an answer together\./;

/** Asks the running brain as Majed (its local token), the way the app does, and reads the streamed answer. */
export function askBrain(options: { url: string; token: string; fetch: typeof fetch; timeoutMs?: number }): Ask {
  return async (prompt) => {
    const response = await options.fetch(`${options.url}/v1/chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      // Thinking off: the prompt is long, which would otherwise turn it on and make the run slow.
      body: JSON.stringify({ message: prompt, think: false }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10 * 60_000),
    });
    if (!response.ok) return { ok: false, answer: "" };
    const text = await response.text();
    for (const block of text.split("\n\n")) {
      const data = block.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n");
      if (!data) continue;
      try {
        const event = JSON.parse(data) as { type?: string; answer?: string; stopReason?: string };
        if (event.type === "turn.finished") {
          const answer = event.answer ?? "";
          const finished = event.stopReason === "answered" || event.stopReason === "step_cap";
          return { ok: finished && !NO_ANSWER.test(answer.trim()), answer };
        }
      } catch {
        // not JSON: ignore the block
      }
    }
    return { ok: false, answer: "" };
  };
}
