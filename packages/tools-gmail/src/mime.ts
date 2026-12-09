/** Reading mail bodies and headers, and building the reply that gets sent. */

export interface Part {
  mimeType?: string | undefined;
  filename?: string | undefined;
  headers?: Array<{ name: string; value: string }> | undefined;
  body?: { data?: string | undefined } | undefined;
  parts?: Part[] | undefined;
}

export function header(part: Part | undefined, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return part?.headers?.find((h) => h.name.toLowerCase() === wanted)?.value;
}

export interface Address {
  name?: string;
  email: string;
}

/** Splits a header such as `"Doe, Jane" <jane@x.com>, bob@y.com` on the commas that separate people. */
export function parseAddressList(text: string | undefined): Address[] {
  if (!text) return [];
  const pieces: string[] = [];
  let current = "";
  let quoted = false;
  let angle = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === "<") angle = true;
    else if (!quoted && char === ">") angle = false;
    if ((char === "," || char === ";") && !quoted && !angle) {
      pieces.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  pieces.push(current);

  const out: Address[] = [];
  for (const piece of pieces) {
    const bracketed = /<([^<>\s]+@[^<>\s]+)>/.exec(piece);
    const bare = /[^\s<>,;"]+@[^\s<>,;"]+/.exec(piece);
    const email = bracketed?.[1] ?? bare?.[0];
    if (!email) continue;
    const name = piece.replace(/<[^>]*>/, "").replace(/^["\s]+|["\s]+$/g, "");
    out.push(name && name !== email ? { name, email } : { email });
  }
  return out;
}

/** A header value on one line: no way to smuggle in another header. */
export const oneLine = (text: string): string => text.replace(/[\r\n]+/g, " ").trim();

const hasNonAscii = (text: string): boolean => /[^\x20-\x7e]/.test(text);

export function encodeSubject(subject: string): string {
  const clean = oneLine(subject);
  return hasNonAscii(clean) ? `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=` : clean;
}

export function replySubject(subject: string | undefined): string {
  const clean = oneLine(subject ?? "");
  if (!clean) return "Re:";
  return /^re:/i.test(clean) ? clean : `Re: ${clean}`;
}

export interface OutgoingReply {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  inReplyTo?: string | undefined;
  references?: string | undefined;
}

/**
 * A header folded at spaces so lines stay within 78 characters where possible
 * (RFC 5322 2.1.1); a single word longer than that keeps a line of its own.
 */
export function foldHeader(name: string, value: string): string {
  const lines: string[] = [];
  let current = `${name}:`;
  for (const word of value.split(/\s+/).filter(Boolean)) {
    if (current.length + 1 + word.length > 78 && current.trim() !== `${name}:`) {
      lines.push(current);
      current = "";
    }
    current += ` ${word}`;
  }
  lines.push(current);
  return lines.join("\r\n");
}

/** The raw message, base64url, as users.messages.send wants it. */
export function buildReply(reply: OutgoingReply): string {
  const lines = [
    `From: ${oneLine(reply.from)}`,
    `To: ${reply.to.map(oneLine).join(", ")}`,
    ...(reply.cc.length ? [`Cc: ${reply.cc.map(oneLine).join(", ")}`] : []),
    `Subject: ${encodeSubject(reply.subject)}`,
    ...(reply.inReplyTo ? [`In-Reply-To: ${oneLine(reply.inReplyTo)}`] : []),
    ...(reply.references ? [foldHeader("References", oneLine(reply.references))] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    (Buffer.from(reply.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").match(/.{1,76}/g) ?? []).join("\r\n"),
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

function decode(data: string | undefined): string {
  return data ? Buffer.from(data, "base64url").toString("utf8") : "";
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function collect(part: Part, mimeType: string, into: string[]): void {
  if (part.filename) return; // an attachment, not the message
  if (part.mimeType === mimeType) into.push(decode(part.body?.data));
  for (const child of part.parts ?? []) collect(child, mimeType, into);
}

/** The readable text of a message: the plain part, or the HTML part with tags removed. */
export function bodyText(payload: Part | undefined): string {
  if (!payload) return "";
  const plain: string[] = [];
  collect(payload, "text/plain", plain);
  if (plain.join("").trim()) return plain.join("\n").trim();
  const html: string[] = [];
  collect(payload, "text/html", html);
  return htmlToText(html.join("\n"));
}
