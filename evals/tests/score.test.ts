import { describe, expect, it } from "vitest";
import { fakeOllama } from "../../apps/brain/src/testing/fakes.ts";
import { ollamaJudge } from "../src/run/score.ts";

describe("score: the yes/no judge", () => {
  it("judge: the question carries Qwen's /no_think switch so the first tokens are the answer, not reasoning", async () => {
    const ollama = fakeOllama([{ content: "YES" }]);
    await ollamaJudge(ollama, "qwen3:8b", 4096)("Is the sky blue?");
    const user = ollama.requests[0]?.messages.at(-1);
    expect(user?.role).toBe("user");
    expect(user?.content).toBe("Is the sky blue?\n\n/no_think");
  });

  it("judge: a YES after an empty think block counts as yes", async () => {
    const ollama = fakeOllama([{ content: "<think>\n\n</think>\n\nYES" }]);
    expect(await ollamaJudge(ollama, "qwen3:8b", 4096)("Is the sky blue?")).toBe(true);
  });

  it("judge: a NO after an empty think block counts as no", async () => {
    const ollama = fakeOllama([{ content: "<think>\n</think>\nNO" }]);
    expect(await ollamaJudge(ollama, "qwen3:8b", 4096)("Is the sky green?")).toBe(false);
  });
});
