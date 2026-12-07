import type { ToolPackage } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import { createToolPackage } from "./index.js";
import { kaguosFixture } from "./testing/fixtures.js";

describe("kaguos drafts: which ones change existing records", () => {
  it("kaguos: drafts that change an existing task or milestone are marked, so the brain can stop them after an empty lookup", async () => {
    const pkg = (await createToolPackage(kaguosFixture().host())) as ToolPackage;
    const marked = pkg.tools.filter((t) => t.kind === "draft" && t.changesExisting).map((t) => t.name).sort();
    expect(marked).toEqual(["add_debug_task_note", "set_debug_task_status", "set_milestone_status"]);
  });
});
