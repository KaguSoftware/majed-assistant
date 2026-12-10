import { fakeContext } from "@assistant/mcp-server/testing";
import { afterEach, describe, expect, it } from "vitest";
import { SALES_GROUP } from "./testing/fixture-db.js";
import { untouched } from "./testing/fake-ui.js";
import { sendWorld, type SendWorldOptions } from "./testing/send-world.js";
import { checkScreen } from "./ui.js";

let world: ReturnType<typeof sendWorld> | undefined;
afterEach(() => world?.close());
const groups = (options: SendWorldOptions = {}) =>
  (world = sendWorld({ ...options, env: { WHATSAPP_SEND_GROUPS: "on", ...options.env }, confirmChat: SALES_GROUP, ui: { title: "Sales team", ...options.ui } }));

describe("whatsapp_draft_send: groups", () => {
  it("group send: with group sending on, a group whose name nothing else shares gets a draft that says it opens through search", async () => {
    const w = groups();
    const draft = await w.draft({ chat: "Sales team", text: "Meeting moved to 3" });
    expect(draft.payload).toMatchObject({ chatJid: SALES_GROUP, chatName: "Sales team", text: "Meeting moved to 3" });
    expect(draft.preview.fields?.find((f) => f.label === "Group")?.value).toMatch(/search by its exact name/);
    expect(draft.preview.fields?.find((f) => f.label === "Number")).toBeUndefined();
  });

  it("group send: with group sending off, a group is still refused and nothing is drafted", async () => {
    const w = (world = sendWorld());
    const result = await w.gateway.call("whatsapp_draft_send", { chat: "Sales team", text: "hi" }, fakeContext());
    expect(JSON.stringify(result)).toMatch(/WHATSAPP_SEND_GROUPS/);
    expect(await w.store.list()).toEqual([]);
  });

  it("group send: refused when another chat's name contains the group's, since the search would show both", async () => {
    const w = groups();
    w.fixture.addChat({ jid: "120363000000000099@g.us", name: "Sales team 2", group: true });
    const result = await w.gateway.call("whatsapp_draft_send", { chat: "Sales team", text: "hi" }, fakeContext());
    expect(JSON.stringify(result)).toMatch(/same or a similar name.*Sales team 2/);
    expect(await w.store.list()).toEqual([]);
  });

  it("group send: an approved draft opens the group by its exact name, checks the header, presses once and confirms the row", async () => {
    const w = groups();
    const done = await w.approve(await w.draft({ chat: "Sales team", text: "Meeting moved to 3" }));
    expect(done.status).toBe("executed");
    expect(w.ui.opened).toEqual([{ phone: "", text: "Meeting moved to 3", group: "Sales team" }]);
    expect(w.ui.presses).toEqual(["Meeting moved to 3"]);
  });

  it("group send: stops before pressing when the open chat's header is not exactly the group", async () => {
    const w = groups({ ui: { title: "Sales team 2" } });
    const done = await w.approve(await w.draft({ chat: "Sales team", text: "hi" }));
    expect(done.status).toBe("failed");
    expect(JSON.stringify(done)).toMatch(/Stopped before sending: the open chat is not Sales team/);
    expect(w.ui.presses).toEqual([]);
  });

  it("group send: a lookalike that appears after drafting stops the send before WhatsApp is touched", async () => {
    const w = groups();
    const draft = await w.draft({ chat: "Sales team", text: "hi" });
    w.fixture.addChat({ jid: "120363000000000098@g.us", name: "Sales team (old)", group: true });
    const done = await w.approve(draft);
    expect(JSON.stringify(done)).toMatch(/same or a similar name/);
    expect(untouched(w.ui)).toBe(true);
  });

  it("group send: turning group sending off after drafting refuses the approved draft", async () => {
    const w = groups();
    const draft = await w.draft({ chat: "Sales team", text: "hi" });
    delete w.envVars["WHATSAPP_SEND_GROUPS"];
    const done = await w.approve(draft);
    expect(JSON.stringify(done)).toMatch(/sending to WhatsApp groups is turned off/);
    expect(untouched(w.ui)).toBe(true);
  });

  it("group send: a header that is only digits never confirms a group, which has no number", () => {
    const screen = { running: true, windowFound: true, windowTitle: null, fieldInWindow: true, focusedRole: "AXTextArea", focusedValue: "hi", paneHeadings: ["+"], paneSendButtons: 1, paneHasChatList: false };
    expect(checkScreen(screen, { chatName: "Sales team", phoneDigits: "", text: "hi" }).ok).toBe(false);
  });
});
