import { describe, expect, it } from "vitest";
import { rrfMerge, RRF_K } from "./rrf.js";

describe("rrfMerge", () => {
  it("rrf: k is 60", () => expect(RRF_K).toBe(60));

  it("rrf: a document in both lists beats one that is first in only one", () => {
    const merged = rrfMerge([["a", "b", "c"], ["c", "d"]]);
    expect(merged[0]!.id).toBe("c");
  });

  it("rrf: score is the sum of 1 / (60 + rank)", () => {
    const [top] = rrfMerge([["a"], ["a"]]);
    expect(top!.score).toBeCloseTo(2 / 61, 12);
  });

  it("rrf: a repeated id inside one list counts once", () => {
    const [top] = rrfMerge([["a", "a"]]);
    expect(top!.score).toBeCloseTo(1 / 61, 12);
  });

  it("rrf: empty lists give nothing", () => expect(rrfMerge([[], []])).toEqual([]));
});
