import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TokenVerifier } from "livekit-server-sdk";
import { createBrainClient } from "./brain.js";
import { PAGE, PAGE_HOST, createPageHandler } from "./page-server.js";

const SRC = dirname(fileURLToPath(import.meta.url));
const config = { liveKitUrl: "ws://127.0.0.1:7880", liveKitKey: "devkey", liveKitSecret: "secret-secret-secret-secret-secret" };

/** Decodes a JWT's claims without checking it; the test only reads what was granted. */
const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8"));

describe("live conversation safety", () => {
  it("safety: the live path calls only the brain's chat, transcribe and spoken-text endpoints, never approvals or drafts", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      if (String(input).endsWith("/spoken")) return Response.json({ turnId: "22222222-2222-4222-8222-222222222222", answer: "ok", stopReason: "interrupted" });
      return String(input).endsWith("/transcribe")
        ? Response.json({ text: "hi", language: "en" })
        : new Response('data: {"type":"turn.finished","conversationId":"11111111-1111-4111-8111-111111111111","answer":"ok"}\n\n');
    }) as typeof fetch;
    const brain = createBrainClient("http://127.0.0.1:8787", "local", fetchImpl);
    await brain.transcribe(new Uint8Array(4));
    for await (const _ of brain.chat("approve the draft", undefined, new AbortController().signal)) void _;
    await brain.spoken("22222222-2222-4222-8222-222222222222", "ok");
    expect(urls).toEqual(["http://127.0.0.1:8787/v1/voice/transcribe", "http://127.0.0.1:8787/v1/chat", "http://127.0.0.1:8787/v1/turns/22222222-2222-4222-8222-222222222222/spoken"]);
  });

  it("safety: no live voice source file or page can reach an approval or draft endpoint", async () => {
    const files = (await readdir(SRC)).filter((f) => f.endsWith(".ts") && !f.includes(".test."));
    for (const file of files) {
      const text = await readFile(join(SRC, file), "utf8");
      expect(text, file).not.toMatch(/\/v1\/drafts|\/approve\b/);
    }
    expect(PAGE).not.toMatch(/\/v1\/|approve/);
  });

  it("safety: a room token lets me talk and listen only: no data messages to the agent, no room admin, short-lived, one room", async () => {
    const handle = createPageHandler(config, "");
    const out = await handle({ method: "POST", url: "/token", host: PAGE_HOST });
    const grant = claims(JSON.parse(String(out.body)).token);
    expect(grant.sub).toBe("majed");
    expect(grant.video).toMatchObject({ roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
    expect(grant.video.room).toMatch(/^live-[0-9a-f-]{36}$/);
    expect(grant.video.roomAdmin).toBeUndefined();
    expect(grant.video.roomCreate).toBeUndefined();
    expect(grant.exp - grant.nbf).toBeLessThanOrEqual(15 * 60);
  });

  it("tokens: the shared minting gives tokens LiveKit's own SDK accepts, with exactly the grants above", async () => {
    const handle = createPageHandler(config, "");
    const { token } = JSON.parse(String((await handle({ method: "POST", url: "/token", host: PAGE_HOST })).body));
    const verified = await new TokenVerifier(config.liveKitKey, config.liveKitSecret).verify(token);
    expect(verified.sub).toBe("majed");
    expect(verified.video).toMatchObject({ roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
    await expect(new TokenVerifier(config.liveKitKey, "another-secret-another-secret-xx").verify(token)).rejects.toThrow();
  });

  it("safety: the page server refuses any other Host, so a web page using DNS rebinding cannot mint a room token", async () => {
    const handle = createPageHandler(config, "");
    for (const host of [undefined, "evil.example:7890", "localhost:7890", "127.0.0.1:80"]) {
      expect((await handle({ method: "POST", url: "/token", host })).status).toBe(421);
    }
  });
});
