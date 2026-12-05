import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readHidden } from "./prompt-input.js";

function streams() {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk: Buffer) => {
    written += chunk.toString();
  });
  return { input, output, written: () => written };
}

describe("hidden password prompt", () => {
  it("password prompt: never echoes what is typed, even after a backspace", async () => {
    const { input, output, written } = streams();
    const answer = readHidden(input, output, "Kagu OS password: ");
    input.write("secr");
    input.write("\x7f");
    input.write("et-pass\r");
    expect(await answer).toBe("secet-pass");
    expect(written()).toBe("Kagu OS password: \n");
  });

  it("password prompt: handles a pasted password with a newline in one chunk", async () => {
    const { input, output, written } = streams();
    const answer = readHidden(input, output, "pw: ");
    input.write("pasted-password\n");
    expect(await answer).toBe("pasted-password");
    expect(written()).not.toContain("pasted");
  });

  it("password prompt: ctrl-c cancels instead of returning a value", async () => {
    const { input, output } = streams();
    const answer = readHidden(input, output, "pw: ");
    input.write("abc\x03");
    await expect(answer).rejects.toThrow("Cancelled.");
  });
});
