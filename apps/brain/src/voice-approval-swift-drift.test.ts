import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APPROVAL_LEAD, APPROVAL_TAIL, APPROVAL_YES } from "./voice-approval.js";

const SWIFT_FILE = fileURLToPath(new URL("../../../packages/voice/helper/Sources/push-to-talk/Voices.swift", import.meta.url));

/** The alternatives inside a `(?:a|b|c)` group, as a set. The brain writes them with String.raw and the helper with #"..."#. */
function alternatives(group: string): Set<string> {
  const match = /^\(\?:(.*)\)$/s.exec(group);
  if (!match) throw new Error(`not a (?:...) group: ${group}`);
  // Optional endings like confirm(?:ed)? are kept as written, so both sides must spell them the same way.
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of match[1]!) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "|" && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  return new Set(parts.map((part) => part.normalize("NFC")));
}

function swiftLiteral(source: string, name: string): string {
  const match = new RegExp(String.raw`^let ${name} = #"(.*)"#\s*$`, "m").exec(source);
  if (!match) throw new Error(`could not find "let ${name} = #"..."#" in Voices.swift; the literal changed shape, so this test needs updating`);
  return match[1]!;
}

describe("voice approval: the Swift helper's approval words match the brain's", () => {
  const source = readFileSync(SWIFT_FILE, "utf8");

  it("voice approval: the helper's approvalWords hold the same words as APPROVAL_YES", () => {
    const swift = alternatives(swiftLiteral(source, "approvalWords"));
    const brain = alternatives(APPROVAL_YES);
    expect([...swift].filter((word) => !brain.has(word))).toEqual([]);
    expect([...brain].filter((word) => !swift.has(word))).toEqual([]);
  });

  it("voice approval: the helper's approvalLeadWords hold the same words as APPROVAL_LEAD", () => {
    const swift = alternatives(swiftLiteral(source, "approvalLeadWords"));
    const brain = alternatives(APPROVAL_LEAD);
    expect([...swift].filter((word) => !brain.has(word))).toEqual([]);
    expect([...brain].filter((word) => !swift.has(word))).toEqual([]);
  });

  it("voice approval: the helper's approvalTailWords hold the same words as APPROVAL_TAIL", () => {
    const swift = alternatives(swiftLiteral(source, "approvalTailWords"));
    const brain = alternatives(APPROVAL_TAIL);
    expect([...swift].filter((word) => !brain.has(word))).toEqual([]);
    expect([...brain].filter((word) => !swift.has(word))).toEqual([]);
  });
});
