// A stand-in for mlx_audio.server used by the unit tests: no model, no Python. Speaks just enough HTTP and WebSocket.
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const host = arg("--host");
const port = Number(arg("--port"));
const delay = arg("--realtime-transcription-delay-ms");
let flakyFailed = false;

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") return void res.end("ok");
  if (req.method === "GET" && req.url === "/args") return void res.end(JSON.stringify({ host, delay, hfOffline: process.env.HF_HUB_OFFLINE }));
  if (req.method === "POST" && req.url === "/v1/audio/transcriptions") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      const field = (n) => new RegExp(`name="${n}"\\r\\n\\r\\n([^\\r]*)`).exec(body)?.[1] ?? "";
      const model = field("model");
      // Like the real server: every upload is written to a temporary file that SIGKILL would leave behind.
      if (process.env.FAKE_TMP_DIR) writeFileSync(`${process.env.FAKE_TMP_DIR}/${(Date.now() / 1000).toFixed(6)}_${randomBytes(16).toString("hex")}.wav`, "voice", { mode: 0o644 });
      if (model.includes("flaky") && !flakyFailed) {
        flakyFailed = true;
        res.statusCode = 500;
        return void res.end("Internal Server Error");
      }
      res.setHeader("content-type", "application/json");
      if (model.includes("bad")) return void res.end(JSON.stringify({ nope: 1 }));
      res.end(JSON.stringify({ text: `${model}|${field("language")}|${field("response_format")}` }));
    });
    return;
  }
  res.statusCode = 404;
  res.end();
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")}\r\n\r\n`);
  const send = (obj) => {
    const payload = Buffer.from(JSON.stringify(obj));
    const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
    socket.write(Buffer.concat([header, payload]));
  };
  let rate = 24000;
  let bytes = 0;
  let chunks = 0;
  send({ type: "session.created", session: { id: "s" } });
  let buffer = Buffer.alloc(0);
  socket.on("data", (d) => {
    buffer = Buffer.concat([buffer, d]);
    for (;;) {
      if (buffer.length < 2) return;
      let len = buffer[1] & 127;
      let offset = 2;
      if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      if (buffer.length < offset + 4 + len) return;
      const mask = buffer.subarray(offset, offset + 4);
      const data = Buffer.from(buffer.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + 4 + len);
      if ((buffer.length >= 0) && (data.length === 0)) continue;
      const msg = JSON.parse(data.toString());
      if (msg.type === "session.update") { rate = msg.session.audio.input.format.rate; send({ type: "session.updated" }); }
      else if (msg.type === "input_audio_buffer.append") { chunks++; bytes += Buffer.from(msg.audio, "base64").length; if (chunks === 1) send({ type: "conversation.item.added" }); }
      else if (msg.type === "input_audio_buffer.commit") {
        send({ type: "conversation.item.input_audio_transcription.delta", delta: "hel" });
        send({ type: "conversation.item.input_audio_transcription.delta", delta: "lo" });
        setTimeout(() => send({ type: "conversation.item.input_audio_transcription.completed", transcript: `hello rate=${rate} chunks=${chunks} bytes=${bytes} model=${new URL(req.url, "http://x").searchParams.get("model")}` }), 30);
      }
    }
  });
});

server.listen(port, host);
process.on("SIGTERM", () => process.exit(0));
