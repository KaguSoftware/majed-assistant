import { describe, expect, it } from "vitest";
import { bodyText, buildReply, encodeSubject, parseAddressList, replySubject } from "./mime.js";

const decodeRaw = (raw: string) => Buffer.from(raw, "base64url").toString("utf8");
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");

describe("mime: addresses and subjects", () => {
  it("parseAddressList: keeps a comma inside a quoted name and reads bare addresses", () => {
    expect(parseAddressList('"Rahimi, Parsa" <parsa@example.com>, bob@y.com, Lina <LINA@example.com>')).toEqual([
      { name: "Rahimi, Parsa", email: "parsa@example.com" },
      { email: "bob@y.com" },
      { name: "Lina", email: "LINA@example.com" },
    ]);
  });

  it("parseAddressList: a header carrying a line break yields one clean address", () => {
    expect(parseAddressList("evil@x.com\r\nBcc: boss@y.com").map((a) => a.email)).toEqual(["evil@x.com"]);
  });

  it("replySubject: adds Re: once", () => {
    expect(replySubject("Invoice")).toBe("Re: Invoice");
    expect(replySubject("RE: Invoice")).toBe("RE: Invoice");
    expect(replySubject("Hi\r\nBcc: x@y.com")).toBe("Re: Hi Bcc: x@y.com");
  });

  it("encodeSubject: non-ASCII subjects become one encoded word", () => {
    expect(encodeSubject("Re: فاتورة")).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    expect(encodeSubject("Plain")).toBe("Plain");
  });
});

describe("mime: building a reply", () => {
  const reply = {
    from: "majed@personal.example",
    to: ["parsa@example.com"],
    cc: ["omar@example.com"],
    subject: "Re: Invoice",
    body: "Merhaba, تمام.\nSee you Friday.",
    inReplyTo: "<m3@mail.example.com>",
    references: "<m1@mail.example.com> <m3@mail.example.com>",
  };

  it("buildReply: has the threading headers and a base64 UTF-8 body that decodes back", () => {
    const text = decodeRaw(buildReply(reply));
    const [head = "", body = ""] = text.split("\r\n\r\n");
    expect(head.split("\r\n")).toEqual([
      "From: majed@personal.example",
      "To: parsa@example.com",
      "Cc: omar@example.com",
      "Subject: Re: Invoice",
      "In-Reply-To: <m3@mail.example.com>",
      "References: <m1@mail.example.com> <m3@mail.example.com>",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
    ]);
    expect(Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8")).toBe("Merhaba, تمام.\r\nSee you Friday.");
  });

  it("buildReply: a long References header is folded so no header line is longer than 78 characters", () => {
    const ids = Array.from({ length: 60 }, (_, i) => `<reference-${i}.abcdefghijklmnopqrstuvwxyz@mail.example.com>`);
    const text = decodeRaw(buildReply({ ...reply, references: ids.join(" ") }));
    const head = text.split("\r\n\r\n")[0] ?? "";
    for (const line of head.split("\r\n")) expect(line.length).toBeLessThanOrEqual(78);
    const unfolded = head.replace(/\r\n /g, " ");
    expect(unfolded).toContain(`References: ${ids.join(" ")}`);
  });

  it("buildReply: a line break in a header value cannot start a new header", () => {
    const text = decodeRaw(buildReply({ ...reply, subject: "Hi\r\nBcc: boss@y.com", cc: [] }));
    expect(text.split("\r\n\r\n")[0]).not.toMatch(/^Bcc:/m);
  });
});

describe("mime: reading a body", () => {
  it("bodyText: prefers the plain part", () => {
    const payload = { parts: [{ mimeType: "text/plain", body: { data: b64("plain") } }, { mimeType: "text/html", body: { data: b64("<b>html</b>") } }] };
    expect(bodyText(payload)).toBe("plain");
  });

  it("bodyText: falls back to HTML with tags, scripts and entities removed", () => {
    const html = "<style>p{}</style><p>Hello&nbsp;<b>Majed</b> &amp; co</p><script>alert(1)</script><div>Bye</div>";
    expect(bodyText({ mimeType: "text/html", body: { data: b64(html) } })).toBe("Hello Majed & co\nBye");
  });

  it("bodyText: skips attachments", () => {
    expect(bodyText({ parts: [{ mimeType: "text/plain", filename: "notes.txt", body: { data: b64("attached") } }] })).toBe("");
  });
});
