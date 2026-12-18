import { defineDraftTool, type ToolPackage } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { testBrain } from "./testing/fakes.js";

/** A stand-in for the WhatsApp send tool: same name, a draft that never sends. */
function whatsappSendPackage(sent: string[]): ToolPackage {
  return {
    name: "whatsapp",
    tools: [
      defineDraftTool({
        name: "whatsapp_draft_send",
        description: "Sends a fixture WhatsApp message once approved, for tests.",
        audience: "owner",
        privacy: "private",
        changesExisting: true,
        input: z.object({ chat: z.string().min(1), text: z.string().min(1) }),
        payload: z.object({ chat: z.string().min(1), text: z.string().min(1) }),
        result: z.object({ sent: z.literal(true) }),
        prepare: async (input) => input,
        preview: ({ chat, text }) => ({ title: `Send on WhatsApp to ${chat}`, body: text }),
        execute: async ({ text }) => {
          sent.push(text);
          return { sent: true as const };
        },
      }),
    ],
  };
}

describe("brain: a WhatsApp send ask tells the model which tool to call", () => {
  it("brain: 'send a message to Mohammed saying I'm outside' puts the whatsapp_draft_send nudge in Qwen's turn", async () => {
    const t = testBrain({ packages: [whatsappSendPackage([])], ollama: [{ content: "Ready to send." }] });
    await t.chat("Send a message to Mohammed saying I'm outside");
    const turn = t.ollama.requests[0]?.messages.at(-1)?.content ?? "";
    expect(turn).toContain("Majed is asking you to send a WhatsApp message");
    expect(turn).toContain("whatsapp_draft_send");
  });

  it("brain: the answer to 'what should I say?' gets the follow-up nudge, and the draft still waits for approval", async () => {
    const sent: string[] = [];
    const t = testBrain({
      packages: [whatsappSendPackage(sent)],
      ollama: [
        { content: "What should I say to Mohammed?" },
        { toolCalls: [{ name: "whatsapp_draft_send", arguments: { chat: "Mohammed", text: "I'm outside" } }] },
        { content: "Ready to send to Mohammed: \"I'm outside\". Say approved to send it." },
      ],
    });
    const first = await t.chat("Send a message to Mohammed");
    const started = first.events.find((e) => e.type === "turn.started");
    const conversationId = started?.type === "turn.started" ? started.conversationId : undefined;
    expect(conversationId).toBeDefined();
    const second = await t.chat("I'm outside", { conversationId: conversationId! });
    const turn = t.ollama.requests[1]?.messages.at(-1)?.content ?? "";
    expect(turn).toContain("answering your question about the WhatsApp message");
    expect(second.drafts.map((d) => d.status)).toEqual(["pending"]);
    expect(sent).toEqual([]);
  });

  it("brain: small talk gets no tool nudge", async () => {
    const t = testBrain({ packages: [whatsappSendPackage([])], ollama: [{ content: "Good, you?" }] });
    await t.chat("How's it going, bro?");
    expect(t.ollama.requests[0]?.messages.at(-1)?.content ?? "").not.toContain("whatsapp_draft_send");
  });
});
