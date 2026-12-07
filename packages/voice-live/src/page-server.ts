/**
 * The room-token server and its page, on http://127.0.0.1:7890. The push-to-talk
 * menu bar helper's "Start conversation" opens it in a small panel of its own
 * (`?embedded=1`), so no browser or terminal is needed; it also still works in
 * Chrome as the phase A test page. It joins a LiveKit room with the microphone
 * (echo cancellation on) and plays the agent's answer from the room. Listens on
 * 127.0.0.1 only; nothing is loaded from the web.
 *
 * At login it runs as a launchd service (launchd/, `pnpm run services:install`):
 *   tsx --env-file=<repo>/.env.local src/page-server.ts
 */
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { PAGE_SERVER_PORT } from "@assistant/voice";
import { AccessToken } from "livekit-server-sdk";
import { loadLiveConfig, type LiveConfig } from "./config.js";

const PORT = PAGE_SERVER_PORT;
export const PAGE_HOST = `127.0.0.1:${PORT}`;

/** Seconds the page waits for the agent to join the room before it gives up and says so. */
export const AGENT_JOIN_TIMEOUT_S = 12;

/** A short-lived token for one room, for me only. */
export async function roomToken(config: { liveKitKey: string; liveKitSecret: string }, room: string): Promise<string> {
  const token = new AccessToken(config.liveKitKey, config.liveKitSecret, { identity: "majed", ttl: "15m" });
  token.addGrant({ room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
  return token.toJwt();
}

/**
 * The page. In the helper (`?embedded=1`) it starts at once and reports its state
 * to the helper through `window.webkit.messageHandlers.live`; the helper ends the
 * conversation by calling `stopLive()`.
 */
export const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Live voice</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { text-align: center; padding: 16px; max-width: 28rem; }
  button { font: inherit; font-size: 1.1rem; padding: .8rem 1.6rem; border-radius: 999px; border: 1px solid; cursor: pointer; }
  #state { margin-top: 1rem; min-height: 1.5em; opacity: .8; }
  body.embedded h1 { display: none; }
  body.embedded main { padding: 8px; }
  body.embedded button { font-size: .95rem; padding: .45rem 1.1rem; }
  body.embedded #state { margin-top: .5rem; font-size: .95rem; }
</style></head>
<body><main>
  <h1>Live voice</h1>
  <button id="go">Start talking</button>
  <p id="state">Not connected</p>
</main>
<script src="/livekit-client.js"></script>
<script>
  const go = document.getElementById("go"), state = document.getElementById("state");
  const helper = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.live;
  const embedded = new URLSearchParams(location.search).get("embedded") === "1" && !!helper;
  if (embedded) document.body.classList.add("embedded");
  const tell = (s, detail) => { if (helper) helper.postMessage(detail ? { state: s, detail: String(detail).slice(0, 300) } : { state: s }); };
  const show = (text, s, detail) => { state.textContent = text; tell(s, detail); };
  let room, joinTimer;
  // Ends the conversation. With a reason, the helper hears "problem" (and why) before anything closes;
  // without one, "ended". In the helper the button stays off afterwards: only the helper starts a conversation.
  async function stopLive(reason) {
    clearTimeout(joinTimer);
    if (reason) show(reason, "problem", reason);
    const r = room; room = undefined;
    if (r) await r.disconnect();
    go.textContent = "Start talking"; go.disabled = embedded;
    if (!reason) show("Not connected", "ended");
  }
  async function startLive() {
    if (room) return;
    if (typeof LivekitClient === "undefined") { await stopLive("The live voice page could not load livekit-client.js. Run pnpm doctor."); return; }
    const { Room, RoomEvent, Track } = LivekitClient;
    go.disabled = true; show("Connecting", "connecting");
    try {
      const response = await fetch("/token", { method: "POST" });
      if (!response.ok) throw new Error("the page server answered " + response.status);
      const { url, token } = await response.json();
      const r = new Room({ audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      room = r;
      r.on(RoomEvent.TrackSubscribed, (track) => { if (track.kind === Track.Kind.Audio) document.body.appendChild(track.attach()); });
      r.on(RoomEvent.ParticipantConnected, () => clearTimeout(joinTimer));
      // The agent is the only other participant: if it leaves (the worker stopped), the conversation is over.
      r.on(RoomEvent.ParticipantDisconnected, () => { if (room === r) stopLive("The assistant left the conversation. Run pnpm doctor if it keeps happening."); });
      r.on(RoomEvent.ParticipantAttributesChanged, (changed, participant) => {
        const s = participant.attributes["lk.agent.state"];
        if (s) { clearTimeout(joinTimer); show(s[0].toUpperCase() + s.slice(1), s); }
      });
      r.on(RoomEvent.Disconnected, () => { if (room === r) stopLive("The connection to the LiveKit server was lost."); });
      await r.connect(url, token);
      await r.localParticipant.setMicrophoneEnabled(true);
      await r.startAudio();
      if (room !== r) return;
      go.textContent = "Stop"; go.disabled = false; show("Listening", "listening");
      if (r.remoteParticipants.size === 0) {
        joinTimer = setTimeout(() => {
          if (room === r && r.remoteParticipants.size === 0) stopLive("The live voice worker did not join. Run pnpm doctor.");
        }, ${AGENT_JOIN_TIMEOUT_S} * 1000);
      }
    } catch (e) {
      await stopLive("Could not connect: " + e.message);
    }
  }
  window.stopLive = () => stopLive();
  go.onclick = () => (room ? stopLive() : startLive());
  if (embedded) startLive();
</script></body></html>`;

export interface PageRequest {
  method: string;
  /** The path with any query, as in `req.url`. */
  url: string;
  host: string | undefined;
}

export interface PageResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

/** Every route of the page server, on plain values so tests need no socket. */
export function createPageHandler(config: Pick<LiveConfig, "liveKitUrl" | "liveKitKey" | "liveKitSecret">, clientJs: Uint8Array | string) {
  return async (req: PageRequest): Promise<PageResponse> => {
    // Refuse any other Host, so a web page using DNS rebinding cannot mint a room token.
    if (req.host !== PAGE_HOST) return { status: 421 };
    const path = req.url.split("?")[0];
    if (req.method === "GET" && path === "/") return { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: PAGE };
    if (req.method === "GET" && path === "/health") return { status: 200, headers: { "content-type": "text/plain" }, body: "ok" };
    if (req.method === "GET" && path === "/livekit-client.js") return { status: 200, headers: { "content-type": "text/javascript" }, body: clientJs };
    if (req.method === "POST" && path === "/token") {
      const token = await roomToken(config, `live-${randomUUID()}`);
      return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ url: config.liveKitUrl, token }) };
    }
    return { status: 404 };
  };
}

if (process.argv[1]?.endsWith("page-server.ts")) {
  const config = loadLiveConfig(process.env);
  // The package's `require` entry is its browser UMD build, which sets window.LivekitClient.
  const clientJs = await readFile(createRequire(import.meta.url).resolve("livekit-client"));
  const handle = createPageHandler(config, clientJs);
  createServer(async (req, res) => {
    const out = await handle({ method: req.method ?? "GET", url: req.url ?? "/", host: req.headers.host }).catch((): PageResponse => ({ status: 500 }));
    res.writeHead(out.status, out.headers).end(out.body);
  }).listen(PORT, "127.0.0.1", () => console.log(`live voice page: http://${PAGE_HOST}`));
}
