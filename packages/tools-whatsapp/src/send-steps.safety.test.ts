import { afterEach, describe, expect, it } from "vitest";
import { createSendSteps, SEND_STEP_PORT, type SendSteps } from "./send-steps.js";
import { recordingLog } from "./testing/fakes.js";

const START = Date.parse("2026-12-05T09:00:00.000Z");
const INPUTS = { phone: "905551110001", text: "the vault code is quokka", pressBy: START + 30_000 };

let steps: SendSteps | undefined;
afterEach(async () => {
  await steps?.close();
  steps = undefined;
});

function world(options: { enabled?: () => boolean } = {}) {
  let now = START;
  const log = recordingLog();
  steps = createSendSteps({ port: 0, now: () => new Date(now), log, enabled: options.enabled ?? (() => true) });
  const s = steps;
  const ask = (body: unknown, remote = "127.0.0.1", origin?: string) => s.handle(body, remote, origin);
  return { steps: s, log, ask, setNow: (ms: number) => void (now = ms) };
}

const REFUSED = { status: 403, body: { error: "refused" } };

describe("safety: the send helper's steps come only from the brain's in-progress send", () => {
  it("steps: the code for open-chat gets the approved number and text once, and the same code again is refused", () => {
    const w = world();
    const session = w.steps.open("draft-1", INPUTS);
    const code = session.issue("open-chat");
    expect(w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" })).toMatchObject({ status: 200, body: { input: { phone: INPUTS.phone, text: INPUTS.text } } });
    expect(w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" })).toEqual(REFUSED);
  });

  it("steps: press-send gets the text, the checked header and the deadline; read-screen gets nothing to act on", () => {
    const w = world();
    const session = w.steps.open("draft-1", INPUTS);
    session.setHeader({ windowTitle: "WhatsApp", paneHeadings: ["Parsa"] });
    const press = session.issue("press-send");
    expect(w.ask({ draftId: "draft-1", code: press, step: "press-send", phase: "begin" }).body).toMatchObject({
      input: { text: INPUTS.text, header: { windowTitle: "WhatsApp", paneHeadings: ["Parsa"] }, pressBy: INPUTS.pressBy },
    });
    const read = session.issue("read-screen");
    expect(w.ask({ draftId: "draft-1", code: read, step: "read-screen", phase: "begin" }).body).toMatchObject({ input: {} });
  });

  it("steps: a wrong code is refused, exactly like a draft with no send in progress", () => {
    const w = world();
    w.steps.open("draft-1", INPUTS).issue("open-chat");
    const wrong = w.ask({ draftId: "draft-1", code: "0".repeat(64), step: "open-chat", phase: "begin" });
    const none = w.ask({ draftId: "draft-9", code: "0".repeat(64), step: "open-chat", phase: "begin" });
    expect(wrong).toEqual(REFUSED);
    expect(none).toEqual(wrong);
  });

  it("steps: a code minted for one draft is refused for another draft", () => {
    const w = world();
    const a = w.steps.open("draft-a", INPUTS).issue("open-chat");
    w.steps.open("draft-b", { ...INPUTS, phone: "905551110002" });
    expect(w.ask({ draftId: "draft-b", code: a, step: "open-chat", phase: "begin" })).toEqual(REFUSED);
  });

  it("steps: a code for one step is refused for another step", () => {
    const w = world();
    const read = w.steps.open("draft-1", INPUTS).issue("read-screen");
    expect(w.ask({ draftId: "draft-1", code: read, step: "press-send", phase: "begin" })).toEqual(REFUSED);
  });

  it("steps: once the send is over, its codes are refused", () => {
    const w = world();
    const session = w.steps.open("draft-1", INPUTS);
    const code = session.issue("open-chat");
    session.end();
    expect(w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" })).toEqual(REFUSED);
  });

  it("steps: a caller that is not on this Mac's loopback is refused, even with the right code", () => {
    const w = world();
    const code = w.steps.open("draft-1", INPUTS).issue("open-chat");
    for (const remote of ["100.64.0.7", "192.168.1.20", ""]) {
      expect(w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" }, remote)).toEqual(REFUSED);
    }
    expect(w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" }, "::ffff:127.0.0.1").status).toBe(200);
  });

  it("steps: a request from a web page (with an Origin header) is refused", () => {
    const w = world();
    const code = w.steps.open("draft-1", INPUTS).issue("open-chat");
    expect(w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" }, "127.0.0.1", "https://evil.example")).toEqual(REFUSED);
  });

  it("steps: after the 30-second window, even an unused code is refused", () => {
    const w = world();
    const code = w.steps.open("draft-1", INPUTS).issue("press-send");
    w.setNow(INPUTS.pressBy + 1);
    expect(w.ask({ draftId: "draft-1", code, step: "press-send", phase: "begin" })).toEqual(REFUSED);
  });

  it("steps: the helper posts its result once, after its begin, and only that result is handed to the send", () => {
    const w = world();
    const session = w.steps.open("draft-1", INPUTS);
    const code = session.issue("read-screen");
    expect(w.ask({ draftId: "draft-1", code, step: "read-screen", phase: "result", reportKey: "0".repeat(64), result: { a: 1 } })).toEqual(REFUSED);
    const { reportKey } = w.ask({ draftId: "draft-1", code, step: "read-screen", phase: "begin" }).body as { reportKey: string };
    expect(w.ask({ draftId: "draft-1", code, step: "read-screen", phase: "result", reportKey, result: { a: 1 } })).toEqual({ status: 200, body: { ok: true } });
    expect(w.ask({ draftId: "draft-1", code, step: "read-screen", phase: "result", reportKey, result: { a: 2 } })).toEqual(REFUSED);
    expect(session.take(code)).toEqual({ a: 1 });
    expect(session.take(code)).toBeUndefined();
  });

  it("steps: codes are random, at least 128 bits, and different every time", () => {
    const w = world();
    const session = w.steps.open("draft-1", INPUTS);
    const codes = Array.from({ length: 50 }, () => session.issue("read-screen"));
    expect(new Set(codes).size).toBe(50);
    for (const code of codes) expect(code).toMatch(/^[0-9a-f]{64}$/);
  });

  it("steps: refusals are logged without the code, the number or the text", () => {
    const w = world();
    const code = w.steps.open("draft-1", INPUTS).issue("open-chat");
    w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" });
    w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" });
    w.ask({ draftId: "draft-1", code: "f".repeat(64), step: "open-chat", phase: "begin" }, "10.0.0.1");
    const logged = w.log.lines.join("\n");
    expect(logged).toMatch(/refused/);
    expect(logged).not.toContain(code);
    expect(logged).not.toMatch(/quokka|905551110001|f{64}/);
  });

  it("steps: malformed requests are refused", () => {
    const w = world();
    w.steps.open("draft-1", INPUTS);
    for (const body of [undefined, "x", {}, { draftId: "draft-1" }, { draftId: "draft-1", code: 5, step: "open-chat", phase: "begin" }]) {
      expect(w.ask(body)).toEqual(REFUSED);
    }
  });

  it("steps: served over HTTP on 127.0.0.1 only, with the real helper's fixed port as the default", async () => {
    expect(SEND_STEP_PORT).toBe(8790);
    const w = world();
    expect(await w.steps.listen()).toBe(true);
    const code = w.steps.open("draft-1", INPUTS).issue("open-chat");
    const response = await fetch(`http://127.0.0.1:${w.steps.port}/step`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ draftId: "draft-1", code, step: "open-chat", phase: "begin" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ input: { phone: INPUTS.phone, text: INPUTS.text } });
  });

  it("steps: a report needs the key that only the begin answer carried, so a stolen code alone cannot report for the helper", () => {
    const w = world();
    const session = w.steps.open("draft-1", INPUTS);
    session.setHeader({ windowTitle: "WhatsApp", paneHeadings: ["Parsa"] });
    const code = session.issue("press-send");
    const begun = w.ask({ draftId: "draft-1", code, step: "press-send", phase: "begin" });
    const { reportKey } = begun.body as { reportKey: string };
    expect(reportKey).toMatch(/^[0-9a-f]{64}$/);
    // Someone who read the code from the FIFO tries to say the press did not happen.
    expect(w.ask({ draftId: "draft-1", code, step: "press-send", phase: "result", result: { pressed: false, reason: "x" } })).toEqual(REFUSED);
    expect(w.ask({ draftId: "draft-1", code, step: "press-send", phase: "result", reportKey: "1".repeat(64), result: { pressed: false, reason: "x" } })).toEqual(REFUSED);
    expect(w.ask({ draftId: "draft-1", code, step: "press-send", phase: "result", reportKey, result: { pressed: true } }).status).toBe(200);
    expect(session.take(code)).toEqual({ pressed: true });
  });

  it("steps: a code for read-screen is refused for press-send even once a header is set", () => {
    const w = world();
    const session = w.steps.open("draft-1", INPUTS);
    session.setHeader({ windowTitle: "WhatsApp", paneHeadings: ["Parsa"] });
    const read = session.issue("read-screen");
    expect(w.ask({ draftId: "draft-1", code: read, step: "press-send", phase: "begin" })).toEqual(REFUSED);
    expect(w.ask({ draftId: "draft-1", code: read, step: "read-screen", phase: "begin" }).status).toBe(200);
  });

  it("steps: an open-chat begin after the deadline is refused, though the code is unused and right", () => {
    const w = world();
    const code = w.steps.open("draft-1", INPUTS).issue("open-chat");
    w.setNow(INPUTS.pressBy + 1);
    expect(w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" })).toEqual(REFUSED);
  });

  it("steps: a copy that may not listen (pnpm run doctor) never binds the port, and says so", async () => {
    steps = createSendSteps({ port: 0, now: () => new Date(START), log: recordingLog(), mayListen: false });
    expect(await steps.listen()).toBe(false);
    expect(steps.listening).toBe(false);
    expect(steps.port).toBeUndefined();
  });

  it("steps: while sending is off, every step is refused, even with a valid code for a running send", () => {
    let on = true;
    const w = world({ enabled: () => on });
    const code = w.steps.open("draft-1", INPUTS).issue("open-chat");
    on = false;
    expect(w.ask({ draftId: "draft-1", code, step: "open-chat", phase: "begin" })).toEqual(REFUSED);
  });
});
