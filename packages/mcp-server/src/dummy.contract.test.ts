import { describe, expect, it } from "vitest";
import { InMemoryDraftStore } from "./draft-store.js";
import { createDummyPackage, type DummyNote } from "./dummy.js";
import { ToolGateway } from "./gateway.js";
import { describeToolContract, fakeContext, OWNER } from "./testing.js";

describeToolContract(() => createDummyPackage(), {
  samples: { dummy_list_notes: {}, dummy_add_note: { text: "buy milk" } },
});

describe("dummy tools", () => {
  it("dummy tools: read, draft, approve and run work end to end", async () => {
    const notes: DummyNote[] = [];
    const gateway = new ToolGateway({ packages: [createDummyPackage(notes)], store: new InMemoryDraftStore() });
    const ctx = fakeContext();

    expect(await gateway.call("dummy_list_notes", {}, ctx)).toMatchObject({ output: { notes: [] } });

    const drafted = await gateway.call("dummy_add_note", { text: "  buy milk " }, ctx);
    if (!drafted.ok || drafted.kind !== "draft") throw new Error("expected a draft");
    expect(drafted.draft.preview).toEqual({ title: "Add a note to the dummy notebook", body: "buy milk" });
    expect(notes).toEqual([]);

    const done = await gateway.approve(drafted.draft.id, OWNER, drafted.draft.payloadHash);
    expect(done).toMatchObject({ status: "executed", result: { note: { id: 1, text: "buy milk" } } });

    expect(await gateway.call("dummy_list_notes", {}, ctx)).toMatchObject({
      output: { notes: [{ id: 1, text: "buy milk" }] },
    });
  });
});
