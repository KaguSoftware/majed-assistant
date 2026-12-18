import { describe, expect, it } from "vitest";
import { testBrain } from "./testing/fakes.js";
import { claimsDraft, isApprovalCommand, NO_DRAFT_CORRECTION } from "./voice-approval.js";

const draftReply = [
  { toolCalls: [{ name: "mail_send", arguments: { to: "ali@example.com", text: "on my way" } }] },
  { content: 'To Ali: "on my way". Say approved to send it.' },
];

describe("spoken approval", () => {
  it("spoken approval: catches the ways I say approved, in English, Turkish and Arabic", () => {
    for (const text of ["approved", "Approved.", "approve", "yes send it", "send it", "go ahead", "okay approved", "send it bro", "onayla", "gönder", "evet gönder", "ارسل", "موافق"]) {
      expect(isApprovalCommand(text), text).toBe(true);
    }
  });

  it("spoken approval: a bare yes, a longer request or a new message is not an approval", () => {
    for (const text of ["yes", "ok", "send it to Sara instead", "send a message to Ali", "approved, but change the time to 5", "what did I approve yesterday", ""]) {
      expect(isApprovalCommand(text), text).toBe(false);
    }
  });

  it("spoken approval: approved by push-to-talk runs the draft the last answer made", async () => {
    const t = testBrain({ ollama: [...draftReply] });
    const first = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    expect(first.drafts).toHaveLength(1);
    const second = await t.chat("approved", { voice: "continue" });
    expect(t.sent).toEqual([{ to: "ali@example.com", text: "on my way" }]);
    expect(second.finished?.answer).toBe("Done: Mail to ali@example.com.");
    expect(t.ollama.requests).toHaveLength(2);
  });

  it("safety: approved without voice (the wake phrase or typed) never runs a draft", async () => {
    const t = testBrain({ ollama: [...draftReply, { content: "Okay." }] });
    const first = await t.chat("tell Ali I'm on my way");
    await t.chat("approved", { conversationId: first.finished!.conversationId });
    expect(t.sent).toEqual([]);
    expect((await t.call("GET", "/v1/drafts?status=pending")).json.drafts).toHaveLength(1);
  });

  it("safety: approved with no draft from the answer right before it sends nothing", async () => {
    const t = testBrain({ ollama: [...draftReply, { content: "It is 5 pm." }] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    await t.chat("what time is it", { voice: "continue" });
    const third = await t.chat("approved", { voice: "continue" });
    expect(t.sent).toEqual([]);
    expect(third.finished?.answer).toContain("nothing was sent");
  });

  it("safety: a model cannot approve by writing approved itself", async () => {
    const t = testBrain({ ollama: [...draftReply.slice(0, 1), { content: "approved" }] });
    await t.chat("tell Ali I'm on my way", { voice: "continue" });
    expect(t.sent).toEqual([]);
  });
});

describe("no draft, no approval claim", () => {
  it("brain: an answer saying it was sent for approval, with no draft made, gets a correction", async () => {
    const t = testBrain({ ollama: [{ content: "I've sent it for approval." }] });
    const turn = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    expect(turn.drafts).toEqual([]);
    expect(turn.finished?.answer).toContain(NO_DRAFT_CORRECTION);
    const spoken = turn.events.flatMap((e) => (e.type === "text.delta" ? [e.text] : [])).join("");
    expect(spoken).toContain(NO_DRAFT_CORRECTION);
  });

  it("brain: an answer with a real draft is left alone", async () => {
    const t = testBrain({ ollama: [draftReply[0]!, { content: "It's waiting for your approval." }] });
    const turn = await t.chat("tell Ali I'm on my way", { voice: "continue" });
    expect(turn.finished?.answer).toBe("It's waiting for your approval.");
  });

  it("claim check: finds approval claims and leaves ordinary answers alone", () => {
    expect(claimsDraft("Sent for approval.")).toBe(true);
    expect(claimsDraft("It's waiting in your approvals inbox.")).toBe(true);
    expect(claimsDraft("I've drafted the message to Ali.")).toBe(true);
    expect(claimsDraft("drafted")).toBe(true);
    expect(claimsDraft("Ali sent you a message at 3 pm.")).toBe(false);
    expect(claimsDraft("You have two meetings today.")).toBe(false);
  });

  it("claim check: 'ready to send' and 'say approved' with no draft are claims too (the WhatsApp send wording)", () => {
    expect(claimsDraft('Ready to send to Mohammed: "I\'m outside". Say approved to send it.')).toBe(true);
    expect(claimsDraft("Say approved and I'll send it.")).toBe(true);
    expect(claimsDraft("Who should I send it to?")).toBe(false);
    expect(claimsDraft("Parsa said the site is ready to launch.")).toBe(false);
  });
});
