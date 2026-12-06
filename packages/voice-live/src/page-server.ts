/**
 * Phase A test page: http://127.0.0.1:7890 in Chrome on this Mac. It joins a
 * LiveKit room with the microphone (echo cancellation on) and plays the agent's
 * answer from the room. Listens on 127.0.0.1 only; nothing is loaded from the web.
 *
 *   tsx --env-file=<repo>/.env.local src/page-server.ts
 */
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { AccessToken } from "livekit-server-sdk";
import { loadLiveConfig } from "./config.js";

const PORT = 7890;

/** A short-lived token for one room, for me only. */
export async function roomToken(config: { liveKitKey: string; liveKitSecret: string }, room: string): Promise<string> {
  const token = new AccessToken(config.liveKitKey, config.liveKitSecret, { identity: "majed", ttl: "15m" });
  token.addGrant({ room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
  return token.toJwt();
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Live voice</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { text-align: center; padding: 16px; max-width: 28rem; }
  button { font: inherit; font-size: 1.1rem; padding: .8rem 1.6rem; border-radius: 999px; border: 1px solid; cursor: pointer; }
  #state { margin-top: 1rem; min-height: 1.5em; opacity: .8; }
</style></head>
<body><main>
  <h1>Live voice</h1>
  <button id="go">Start talking</button>
  <p id="state">Not connected</p>
</main>
<script src="/livekit-client.js"></script>
<script>
  const { Room, RoomEvent, Track } = LivekitClient;
  const go = document.getElementById("go"), state = document.getElementById("state");
  let room;
  go.onclick = async () => {
    if (room) { await room.disconnect(); room = undefined; go.textContent = "Start talking"; state.textContent = "Not connected"; return; }
    go.disabled = true; state.textContent = "Connecting";
    try {
      const { url, token } = await (await fetch("/token", { method: "POST" })).json();
      room = new Room({ audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      room.on(RoomEvent.TrackSubscribed, (track) => { if (track.kind === Track.Kind.Audio) document.body.appendChild(track.attach()); });
      room.on(RoomEvent.ParticipantAttributesChanged, (changed, participant) => {
        const s = participant.attributes["lk.agent.state"]; if (s) state.textContent = s[0].toUpperCase() + s.slice(1);
      });
      room.on(RoomEvent.Disconnected, () => { state.textContent = "Disconnected"; });
      await room.connect(url, token);
      await room.localParticipant.setMicrophoneEnabled(true);
      go.textContent = "Stop"; state.textContent = "Listening";
    } catch (e) { state.textContent = "Could not connect: " + e.message; room = undefined; }
    go.disabled = false;
  };
</script></body></html>`;

if (process.argv[1]?.endsWith("page-server.ts")) {
  const config = loadLiveConfig(process.env);
  // The package's `require` entry is its browser UMD build, which sets window.LivekitClient.
  const clientJs = await readFile(createRequire(import.meta.url).resolve("livekit-client"));
  createServer(async (req, res) => {
    // Refuse any other Host, so a web page using DNS rebinding cannot mint a room token.
    if (req.headers.host !== `127.0.0.1:${PORT}`) return res.writeHead(421).end();
    if (req.method === "GET" && req.url === "/") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
    if (req.method === "GET" && req.url === "/livekit-client.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(clientJs);
    if (req.method === "POST" && req.url === "/token") {
      const token = await roomToken(config, `live-${randomUUID()}`);
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: config.liveKitUrl, token }));
    }
    res.writeHead(404).end();
  }).listen(PORT, "127.0.0.1", () => console.log(`live voice test page: http://127.0.0.1:${PORT}`));
}
