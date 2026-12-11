import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BRAIN_API_PORT, MAX_HOPS } from "./port-owner.js";
import { SEND_STEP_PORT } from "./send-steps.js";
import {
  checkScreen,
  fieldHasText,
  HELPER_BUNDLE_ID,
  helperAppRunner,
  HelperMismatchError,
  HelperMissingError,
  macWhatsAppUi,
  PermissionError,
  ScreenSchema,
  type Screen,
} from "./ui.js";

const EXPECTED = { chatName: "Parsa", phoneDigits: "905551110001", text: "On my way\nsee you" };
const GOOD: Screen = {
  running: true,
  windowFound: true,
  windowTitle: "WhatsApp",
  fieldInWindow: true,
  focusedRole: "AXTextArea",
  focusedValue: "On my way\nsee you",
  paneHeadings: ["Parsa"],
  paneSendButtons: 1,
  paneHasChatList: false,
};
const check = (patch: Partial<Screen>) => {
  const verdict = checkScreen({ ...GOOD, ...patch }, EXPECTED);
  return verdict.ok ? { ok: true } : verdict;
};

describe("whatsapp ui: checking the screen before send", () => {
  it("screen check: passes when the approved chat is open and the field holds exactly the approved text", () => {
    expect(check({})).toEqual({ ok: true });
    expect(checkScreen(GOOD, EXPECTED)).toEqual({ ok: true, header: { windowTitle: "WhatsApp", paneHeadings: ["Parsa"] } });
  });

  it("screen check: a chat-list heading elsewhere in the window never counts; only the pane's one heading does", () => {
    expect(check({ paneHeadings: ["Chats", "Parsa"] })).toMatchObject({ ok: false, reason: expect.stringMatching(/more than one heading/) });
    expect(check({ paneHeadings: ["Leyla"] })).toMatchObject({ ok: false, reason: "the open chat is not Parsa" });
  });

  it("screen check: a window title naming another chat disagrees with the header", () => {
    expect(check({ windowTitle: "Leyla" })).toMatchObject({ ok: false, reason: expect.stringMatching(/disagree/) });
  });

  it("screen check: refuses a pane that also holds the chat list or search results", () => {
    expect(check({ paneHasChatList: true })).toMatchObject({ ok: false, reason: expect.stringMatching(/chat list or search results/) });
  });

  it("screen check: refuses a message field outside the front window", () => {
    expect(check({ fieldInWindow: false })).toMatchObject({ ok: false });
  });

  it("before opening: a focused field holding text counts as not empty; spaces or no text field do not", () => {
    expect(fieldHasText({ ...GOOD, focusedValue: "half-typed" })).toBe(true);
    expect(fieldHasText({ ...GOOD, focusedValue: "  " })).toBe(false);
    expect(fieldHasText({ ...GOOD, focusedRole: "AXButton", focusedValue: "x" })).toBe(false);
  });

  it("screen check: matches the chat name in the window title, ignoring case, spaces and direction marks", () => {
    expect(check({ windowTitle: "‎ PARSA ", paneHeadings: [] })).toEqual({ ok: true });
  });

  it("screen check: matches an unsaved contact by its formatted number", () => {
    expect(check({ paneHeadings: ["+90 (555) 111-00-01"] })).toEqual({ ok: true });
  });

  it("screen check: matches the chat with yourself, which WhatsApp shows as your name plus (You)", () => {
    expect(check({ paneHeadings: ["Parsa (You)"] })).toEqual({ ok: true });
    expect(check({ paneHeadings: ["Parsa (Work)"] })).toMatchObject({ ok: false });
  });

  it("screen check: a different number is not the chat", () => {
    expect(check({ paneHeadings: ["+90 555 111 00 02"] })).toMatchObject({ ok: false });
  });

  it("screen check: a name that only contains the approved name is not the chat", () => {
    expect(check({ paneHeadings: ["Parsa Office"] })).toMatchObject({ ok: false, reason: "the open chat is not Parsa" });
  });

  it("screen check: refuses text that differs by one character, or by trailing space", () => {
    expect(check({ focusedValue: "On my way\nsee you." })).toMatchObject({ ok: false, reason: expect.stringMatching(/exactly the approved text/) });
    expect(check({ focusedValue: "On my way\nsee you " })).toMatchObject({ ok: false });
  });

  it("screen check: accepts the same text with Windows line endings or another Unicode form", () => {
    expect(check({ focusedValue: "On my way\r\nsee you" })).toEqual({ ok: true });
    const decomposed = { ...EXPECTED, text: "Görüşürüz" };
    expect(checkScreen({ ...GOOD, focusedValue: "Görüşürüz".normalize("NFD") }, decomposed)).toMatchObject({ ok: true });
  });

  it("screen check: refuses when nothing is focused, or the focus is not a text field", () => {
    expect(check({ focusedRole: null })).toMatchObject({ ok: false });
    expect(check({ focusedRole: "AXButton" })).toMatchObject({ ok: false });
  });

  it("screen check: refuses with no send button, or with more than one", () => {
    expect(check({ paneSendButtons: 0 })).toMatchObject({ ok: false });
    expect(check({ paneSendButtons: 2 })).toMatchObject({ ok: false });
  });

  it("screen check: refuses when WhatsApp is closed or has no window", () => {
    expect(check({ running: false })).toMatchObject({ ok: false, reason: "WhatsApp desktop is not running" });
    expect(check({ windowFound: false })).toMatchObject({ ok: false, reason: "WhatsApp's window could not be found" });
  });

  it("screen schema: refuses an answer from the UI script that is not the expected shape", () => {
    expect(ScreenSchema.safeParse({ ...GOOD, paneSendButtons: "1" }).success).toBe(false);
    expect(ScreenSchema.safeParse({ running: true }).success).toBe(false);
  });
});


describe("whatsapp ui: the send helper, with a fake runner (the real helper is never started)", () => {
  const TICKET = { draftId: "11111111-2222-4333-8444-555555555555", code: "a".repeat(64) };
  type Call = { args: string[]; secret: string | undefined };
  function helper(answer: (args: string[]) => { stdout?: string; stderr?: string } | Error) {
    const calls: Call[] = [];
    const ui = macWhatsAppUi({
      run: async (args, secret) => {
        calls.push({ args, secret });
        const out = answer(args);
        if (out instanceof Error) throw out;
        return { stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
      },
    });
    return { ui, calls };
  }
  const OK = { stdout: '{"ok":true}' };

  it("helper: each screen step passes only the draft id and the one-time code, never a number, a text, a header or a deadline", async () => {
    const { ui, calls } = helper(() => OK);
    await ui.readScreen(TICKET);
    await ui.openChat(TICKET);
    await ui.pressSend(TICKET);
    expect(calls).toEqual([
      { args: ["read-screen"], secret: JSON.stringify(TICKET) },
      { args: ["open-chat"], secret: JSON.stringify(TICKET) },
      { args: ["press-send"], secret: JSON.stringify(TICKET) },
    ]);
  });

  it("helper: the permission and the window come from status, which needs no code", async () => {
    const { ui, calls } = helper(() => ({ stdout: '{"installed":true,"running":true,"trusted":true,"windowFound":false}' }));
    expect(await ui.accessibilityAllowed()).toBe(true);
    expect(await ui.windowFound()).toBe(false);
    expect(calls.map((c) => [c.args, c.secret])).toEqual([[["status"], undefined], [["status"], undefined]]);
  });

  it("helper: not_trusted is the permission error; refused means the brain did not vouch for the step", async () => {
    expect(await helper(() => ({ stderr: '{"error":"not_trusted"}' })).ui.readScreen(TICKET).catch((e: unknown) => e)).toBeInstanceOf(PermissionError);
    const refused = await helper(() => ({ stderr: '{"error":"refused"}' })).ui.openChat(TICKET).catch((e: unknown) => e);
    expect((refused as Error).message).toMatch(/refused/);
  });

  it("helper: unknown answers and leaky runner errors never pass through", async () => {
    const odd = await helper(() => ({ stderr: "the vault code went wrong" })).ui.readScreen(TICKET).catch((e: unknown) => e);
    expect((odd as Error).message).not.toMatch(/vault/);
    const leaky = await helper(() => new Error(`failed with ${TICKET.code} the vault code`)).ui.pressSend(TICKET).catch((e: unknown) => e);
    expect((leaky as Error).message).not.toMatch(/vault|aaaa/);
  });

  it("helper: a helper that is not built is reported as such, and nothing is started", async () => {
    const ui = macWhatsAppUi({ app: join(tmpdir(), "no-such-folder", "WhatsAppSendHelper.app") });
    for (const attempt of [ui.readScreen(TICKET), ui.accessibilityAllowed(), ui.openChat(TICKET)]) {
      expect(await attempt.catch((e: unknown) => e)).toBeInstanceOf(HelperMissingError);
    }
  });

  it("ui.ts: the TypeScript side no longer drives the screen itself (no osascript, no System Events)", () => {
    const source = readFileSync(fileURLToPath(new URL("./ui.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/osascript|System Events|JavaScript for Automation/);
  });
});

describe("whatsapp ui: starting the helper app (with a stand-in for `open`)", () => {
  /** A folder shaped like the built helper app, with this bundle id in its Info.plist. */
  function fakeApp(bundleId: string | undefined): string {
    const app = join(mkdtempSync(join(tmpdir(), "wa-app-")), "WhatsAppSendHelper.app");
    mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
    if (bundleId !== undefined) {
      writeFileSync(
        join(app, "Contents", "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleIdentifier</key>\n\t<string>${bundleId}</string>\n</dict>\n</plist>\n`,
      );
    }
    return app;
  }
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1] as string;
  const SECRET = JSON.stringify({ draftId: "d-1", code: "c".repeat(64) });

  it("runner: the id and code reach the helper through a FIFO (never a file), in a 0700 folder with 0600 files, removed afterwards", async () => {
    const seen: { fifo?: boolean; dirMode?: number; outMode?: number; received?: string; dir?: string } = {};
    const run = helperAppRunner(fakeApp(HELPER_BUNDLE_ID), {
      launch: async (args) => {
        const input = after(args, "--stdin");
        seen.dir = dirname(input);
        seen.fifo = statSync(input).isFIFO();
        seen.dirMode = statSync(seen.dir).mode & 0o777;
        seen.outMode = statSync(after(args, "--stdout")).mode & 0o777;
        seen.received = await readFile(input, "utf8");
        writeFileSync(after(args, "--stdout"), '{"ok":true}');
        writeFileSync(after(args, "--done"), "");
      },
    });
    expect(await run(["read-screen"], SECRET)).toEqual({ stdout: '{"ok":true}', stderr: "" });
    expect(seen).toMatchObject({ fifo: true, dirMode: 0o700, outMode: 0o600 });
    expect(seen.received?.trim()).toBe(SECRET);
    expect(existsSync(seen.dir as string)).toBe(false);
  });

  it("runner: when the launch fails, the folder is removed as well", async () => {
    let dir = "";
    const run = helperAppRunner(fakeApp(HELPER_BUNDLE_ID), {
      launch: async (args) => {
        dir = dirname(after(args, "--stdin"));
        throw new Error("open failed");
      },
    });
    await expect(run(["status"])).rejects.toThrow();
    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);
  });

  it("runner: an app whose bundle id is not the send helper's is refused before it is started", async () => {
    for (const id of ["com.example.other", undefined]) {
      let launched = false;
      const run = helperAppRunner(fakeApp(id), { launch: async () => void (launched = true) });
      expect(await run(["status"]).catch((e: unknown) => e), String(id)).toBeInstanceOf(HelperMismatchError);
      expect(launched).toBe(false);
    }
  });
});

const HELPER_BINARY = fileURLToPath(new URL("../../../helpers/whatsapp-send/.build/release/whatsapp-send-helper", import.meta.url));

describe("whatsapp send helper: the Swift source", () => {
  const source = readFileSync(fileURLToPath(new URL("../../../helpers/whatsapp-send/Sources/whatsapp-send-helper/main.swift", import.meta.url)), "utf8");
  const body = (name: string) => {
    const start = source.indexOf(`func ${name}(`);
    const end = source.indexOf("\nfunc ", start + 1);
    return source.slice(start, end === -1 ? undefined : end);
  };

  it("helper source: acts only on WhatsApp's bundle id, and takes no process id, path or URL from its input", () => {
    expect(source).toContain('let BUNDLE_ID = "net.whatsapp.WhatsApp"');
    expect(source.match(/runningApplications\(withBundleIdentifier: BUNDLE_ID\)/g)).toHaveLength(1);
    expect(source).not.toMatch(/NSAppleScript|OSAScript|CGEvent/);
    // The one program it runs is launchctl, by its absolute path on the sealed system volume.
    expect([...source.matchAll(/executableURL = URL\(fileURLWithPath: "([^"]+)"\)/g)].map((m) => m[1])).toEqual(["/bin/launchctl"]);
    expect(source.match(/Process\(\)/g)).toHaveLength(1);
  });

  it("helper source: sets screen values only while opening a group, and only the group's name, the approved text, or focus and selection", () => {
    const group = body("openGroup");
    expect(group).toContain("func openGroup(name: String, message: String)");
    expect(source.replace(group, "")).not.toMatch(/AXUIElementSetAttributeValue/);
    const sets = [...group.matchAll(/AXUIElementSetAttributeValue\((\w+), (\w+) as CFString, ([^)]+?)\)/g)].map((m) => `${m[1]} ${m[2]} ${m[3]}`);
    expect(sets.sort()).toEqual(
      [
        'search kAXValueAttribute "" as CFString',
        "search kAXFocusedAttribute kCFBooleanTrue",
        "search kAXValueAttribute name as CFString",
        "row kAXSelectedAttribute kCFBooleanTrue",
        "field kAXValueAttribute message as CFString",
      ].sort(),
    );
    expect(group.match(/AXUIElementSetAttributeValue/g)).toHaveLength(sets.length);
  });

  it("helper source: stdin carries only the draft id and the code; the number, text, header and deadline come from the brain", () => {
    expect(body("parseRequest")).toMatch(/Set\(object\.keys\) == \["draftId", "code"\]/);
    expect(source).not.toMatch(/(request|input|object)\["(phone|text|header|pressBy)"\]/);
    expect(source).toMatch(/fromBrain\["phone"\]/);
    expect(source).toMatch(/fromBrain\["text"\]/);
    expect(source).toMatch(/fromBrain\["pressBy"\]/);
  });

  it("helper source: asks the brain on 127.0.0.1 at the fixed port, never a port or host from its caller", () => {
    expect(source).toContain(`let BRAIN_PORT = ${SEND_STEP_PORT}`);
    expect(source).toContain('"http://127.0.0.1:\\(BRAIN_PORT)/step"');
    expect(source).not.toMatch(/--port|--host|CommandLine\.arguments\[2\]/);
  });

  it("helper source: every step that touches WhatsApp asks the brain first, before any WhatsApp call", () => {
    for (const name of ["readScreen", "openChat", "pressSend"]) {
      const fn = body(name);
      const begin = fn.indexOf("beginStep(");
      expect(begin, name).toBeGreaterThan(-1);
      for (const touch of ["appElement()", "NSWorkspace", "whatsAppApp()", "snapshot("]) {
        const at = fn.indexOf(touch);
        if (at !== -1) expect(at, `${name}: ${touch}`).toBeGreaterThan(begin);
      }
    }
  });

  it("helper source: status reads no WhatsApp content, and the commands are fixed, refusing anything else", () => {
    const status = body("status");
    expect(status).not.toMatch(/snapshot\(|kAXValueAttribute|kAXTitleAttribute|scan\(/);
    const commands = [...source.matchAll(/^case "([a-z-]+)":/gm)].map((m) => m[1]);
    expect(commands).toEqual(["status", "request-access", "read-screen", "open-chat", "press-send", "self-test"]);
    expect(source).toMatch(/default:\n\s+fail\(\.unknownCommand\)/);
  });

  it("helper source: before saying anything, it finds the process that accepted its own connection and checks it is the brain", () => {
    const ask = body("askBrain");
    // The peer: the one socket whose local port is 8790 and whose foreign port is the helper's own (getsockname).
    expect(ask).toMatch(/getsockname\(fd/);
    expect(body("acceptingPeer")).toMatch(/\$0\.localPort == BRAIN_PORT && \$0\.foreignPort == myPort && \$0\.state == Int32\(TSI_S_ESTABLISHED\)/);
    const check = ask.indexOf("peerIsBrain(");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(ask.indexOf("send(fd"));
    expect(ask.slice(check)).toMatch(/fail\(\.notBrain\)/);
    expect(source).toContain('let BRAIN_LABEL = "com.majed.assistant.brain"');
    expect(source).toContain(`let BRAIN_API_PORT = ${BRAIN_API_PORT}`);
    expect(source).toContain('let LAUNCHER_NAMES: Set<String> = ["node", "sh"]');
    expect(source).toContain(`let MAX_HOPS = ${MAX_HOPS}`);
    expect(body("brainPid")).toContain('"print", "gui/\\(getuid())/\\(BRAIN_LABEL)"');
    expect(body("parentPid")).toMatch(/PROC_PIDTBSDINFO/);
    expect(body("processName")).toMatch(/proc_pidpath/);
  });

  it("helper source: one of this user's processes it cannot read makes it do nothing (other users' processes are skipped)", () => {
    const sockets = body("tcpSockets");
    expect(sockets).toMatch(/PROC_PIDT_SHORTBSDINFO/);
    expect(sockets).toMatch(/pbsi_uid != getuid\(\)/);
    // An unreadable file table of a process of this user (other than one that just exited) is "cannot confirm".
    expect(sockets).toMatch(/if errno == ESRCH \{ continue \}\s*return nil/);
    expect(body("askBrain")).toMatch(/guard let sockets = tcpSockets\(\) else \{ fail\(\.notBrain\) \}/);
  });

  it("helper source: the self-test covers the brain decision with injected facts, like the TypeScript twin", () => {
    const test = body("selfTest");
    for (const name of [
      "this Mac's real chain",
      "a launcher chain through sh",
      "a tool the brain started",
      "more than 4 hops",
      "not serving the API port",
      "no brain under launchd",
      "launchd itself is never the brain",
      "an unrelated process",
      "unknown parent or a loop",
      "no peer found",
    ]) {
      expect(test, name).toContain(`("peer: ${name}"`);
    }
    expect(test).toMatch(/\("launchctl: only a nested pid"/);
  });

  it.skipIf(process.platform !== "darwin" || !existsSync(HELPER_BINARY))("helper binary: its self-test passes (brain decision, launchctl parsing, request rules), touching nothing", () => {
    expect(execFileSync(HELPER_BINARY, ["self-test"], { encoding: "utf8" }).trim()).toBe('{"ok":true}');
  });

  it("helper source: checks the deadline right before the press, after the last scan", () => {
    const deadline = source.indexOf("Date().timeIntervalSince1970 * 1000 > pressBy");
    const press = source.indexOf("AXUIElementPerformAction(button, kAXPressAction");
    expect(deadline).toBeGreaterThan(-1);
    expect(press).toBeGreaterThan(deadline);
    expect(source.slice(deadline, press)).not.toMatch(/scan\(|snapshot\(/);
  });

  it("helper source: keeps the brain's reportKey from begin and sends it with the step result, or the brain refuses every send", () => {
    // send-steps.ts refuses a result without the key it handed out at begin ("report without its key").
    expect(body("beginStep")).toMatch(/let reportKey = answer\["reportKey"\] as\? String/);
    expect(source).toMatch(/struct Ticket \{[^}]*let reportKey: String/);
    expect(body("report")).toMatch(/"reportKey": ticket\.reportKey/);
  });

  it("helper source: the self-test covers refusing a request that carries a number or a text", () => {
    expect(body("selfTest")).toMatch(/parseRequest\([^)]*phone/);
    expect(body("selfTest")).toMatch(/parseRequest\([^)]*text/);
  });
});
