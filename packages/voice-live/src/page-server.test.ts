import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { PAGE_SERVER_PORT } from "@assistant/voice";
import { PAGE, PAGE_HOST, createPageHandler } from "./page-server.js";

const config = { liveKitUrl: "ws://127.0.0.1:7880", liveKitKey: "devkey", liveKitSecret: "secret-secret-secret-secret-secret" };
const handle = createPageHandler(config, "window.LivekitClient = {};");
const get = (url: string, host = PAGE_HOST) => handle({ method: "GET", url, host });

/**
 * Runs the page's script in a sandbox with a fake LiveKit room, a fake page
 * server and a fake helper, recording what the helper is told and in what order.
 */
function runPage(options: { embedded?: boolean; agentJoins?: boolean; tokenStatus?: number; clientLoaded?: boolean } = {}) {
  const { embedded = true, agentJoins = true, tokenStatus = 200, clientLoaded = true } = options;
  const script = /<script>\n([\s\S]*?)<\/script>/.exec(PAGE)![1]!;
  const messages: Array<{ state: string; detail?: string }> = [];
  const events: string[] = [];
  const timers: Array<() => void> = [];
  let tokenRequests = 0;
  const element = () => ({ textContent: "", disabled: false, onclick: undefined as undefined | (() => unknown) });
  const button = element();
  const elements: Record<string, ReturnType<typeof element>> = { go: button, state: element() };
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const remote = new Map<string, unknown>();
  const room = {
    remoteParticipants: remote,
    localParticipant: { setMicrophoneEnabled: async () => undefined },
    on(event: string, handler: (...args: unknown[]) => void) {
      handlers.set(event, handler);
      return room;
    },
    async connect() {
      if (agentJoins) remote.set("agent", {});
    },
    async startAudio() {},
    async disconnect() {
      events.push("disconnect");
    },
    agentState(value: string) {
      handlers.get("participantAttributesChanged")?.({}, { attributes: { "lk.agent.state": value } });
    },
    agentLeaves() {
      remote.clear();
      handlers.get("participantDisconnected")?.({});
    },
  };
  const context: Record<string, unknown> = {
    document: { getElementById: (id: string) => elements[id], body: { classList: { add() {} }, appendChild() {} } },
    location: { search: embedded ? "?embedded=1" : "" },
    URLSearchParams,
    String,
    Error,
    fetch: async () => {
      tokenRequests += 1;
      return new Response(JSON.stringify({ url: "ws://127.0.0.1:7880", token: "t" }), { status: tokenStatus });
    },
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout: () => undefined,
    ...(clientLoaded
      ? {
          LivekitClient: {
            Room: function Room() {
              return room;
            },
            RoomEvent: { TrackSubscribed: "trackSubscribed", ParticipantConnected: "participantConnected", ParticipantDisconnected: "participantDisconnected", ParticipantAttributesChanged: "participantAttributesChanged", Disconnected: "disconnected" },
            Track: { Kind: { Audio: "audio" } },
          },
        }
      : {}),
  };
  context.window = {
    ...(embedded
      ? {
          webkit: {
            messageHandlers: {
              live: {
                postMessage(message: { state: string; detail?: string }) {
                  messages.push(message);
                  events.push(`post:${message.state}`);
                },
              },
            },
          },
        }
      : {}),
  };
  runInNewContext(script, context);
  const win = context.window as { stopLive?: () => Promise<void> };
  return {
    messages,
    events,
    button,
    room: clientLoaded ? room : undefined,
    get tokenRequests() {
      return tokenRequests;
    },
    settle: () => new Promise((resolve) => setTimeout(resolve, 10)),
    fireTimers: () => timers.splice(0).forEach((fn) => fn()),
    stop: () => win.stopLive!(),
  };
}

describe("page server", () => {
  it("page server: listens on the port the helper and pnpm run doctor use", () => {
    expect(PAGE_HOST).toBe(`127.0.0.1:${PAGE_SERVER_PORT}`);
  });

  it("page server: /health answers ok for pnpm run doctor", async () => {
    expect(await get("/health")).toMatchObject({ status: 200, body: "ok" });
  });

  it("page server: the helper's embedded page (/?embedded=1) is the same page", async () => {
    expect(await get("/?embedded=1")).toMatchObject({ status: 200, body: PAGE });
  });

  it("page server: a token comes back with the LiveKit URL", async () => {
    const out = await handle({ method: "POST", url: "/token", host: PAGE_HOST });
    expect(out.status).toBe(200);
    const body = JSON.parse(String(out.body));
    expect(body.url).toBe(config.liveKitUrl);
    expect(body.token.split(".")).toHaveLength(3);
  });

  it("page server: unknown paths are 404", async () => {
    expect((await get("/admin")).status).toBe(404);
  });

  it("page: in the helper it starts by itself and reports connecting, listening, then the agent's states", async () => {
    const page = runPage();
    await page.settle();
    page.room!.agentState("thinking");
    expect(page.messages).toEqual([{ state: "connecting" }, { state: "listening" }, { state: "thinking" }]);
    expect(page.tokenRequests).toBe(1);
  });

  it("page: in Chrome it waits for the button and tells no helper", async () => {
    const page = runPage({ embedded: false });
    await page.settle();
    expect(page.tokenRequests).toBe(0);
  });

  it("page: when the worker does not join in time, the helper hears problem with the reason before the room closes, and never ended", async () => {
    const page = runPage({ agentJoins: false });
    await page.settle();
    page.fireTimers();
    await page.settle();
    expect(page.messages).toEqual([{ state: "connecting" }, { state: "listening" }, { state: "problem", detail: "The live voice worker did not join. Run pnpm run doctor." }]);
    expect(page.events).toEqual(["post:connecting", "post:listening", "post:problem", "disconnect"]);
  });

  it("page: when the agent leaves mid-conversation (the worker stopped), the conversation ends with a problem", async () => {
    const page = runPage();
    await page.settle();
    page.room!.agentLeaves();
    await page.settle();
    expect(page.messages.at(-1)).toEqual({ state: "problem", detail: "The assistant left the conversation. Run pnpm run doctor if it keeps happening." });
    expect(page.events.at(-1)).toBe("disconnect");
  });

  it("page: a page server error on /token ends with a problem instead of hanging", async () => {
    const page = runPage({ tokenStatus: 500 });
    await page.settle();
    expect(page.messages).toEqual([{ state: "connecting" }, { state: "problem", detail: "Could not connect: the page server answered 500" }]);
  });

  it("page: if livekit-client.js did not load, it says so instead of hanging", async () => {
    const page = runPage({ clientLoaded: false });
    await page.settle();
    expect(page.messages).toEqual([{ state: "problem", detail: "The live voice page could not load livekit-client.js. Run pnpm run doctor." }]);
  });

  it("page: the helper's stopLive leaves the room, says ended, and leaves the button off so the panel cannot start another", async () => {
    const page = runPage();
    await page.settle();
    await page.stop();
    expect(page.events.slice(-2)).toEqual(["disconnect", "post:ended"]);
    expect(page.button.disabled).toBe(true);
  });

  it("page: loads nothing from the web, only its own livekit-client.js", () => {
    expect(PAGE.match(/src="[^"]*"/g)).toEqual(['src="/livekit-client.js"']);
    expect(PAGE).not.toMatch(/https?:\/\//);
  });
});
