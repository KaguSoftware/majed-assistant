import { describe, expect, it } from "vitest";
import { redactSecrets } from "./redact.js";

const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaWF0IjoxfQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ";

describe("redactSecrets", () => {
  const cases: Array<[what: string, input: string, secret: string]> = [
    ["a Supabase or session JWT", `key is ${JWT} ok`, JWT],
    ["an Anthropic API key", "sk-ant-api03-abcdefghijklmnopqrstuvwx", "sk-ant-api03-abcdefghijklmnopqrstuvwx"],
    ["an OpenAI-style key", "use sk-proj-abcdefghijklmnopqrstuvwxyz123456", "sk-proj-abcdefghijklmnopqrstuvwxyz123456"],
    ["a GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a Supabase secret key", "sb_secret_abcdefghijklmnopqrstuv", "sb_secret_abcdefghijklmnopqrstuv"],
    ["a Google API key", "AIzaSyA-abcdefghijklmnopqrstuvwxyz012345", "AIzaSyA-abcdefghijklmnopqrstuvwxyz012345"],
    ["an AWS access key id", "AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["a bearer token", "Authorization: Bearer abcdef0123456789abcdef", "abcdef0123456789abcdef"],
    ["a password in prose", "the wifi password: hunter2hunter2", "hunter2hunter2"],
    ["a password in JSON", JSON.stringify({ password: "s3cret-value" }), "s3cret-value"],
    ["a password in JSON inside JSON", JSON.stringify({ body: JSON.stringify({ api_key: "abc123def456" }) }), "abc123def456"],
    ["an env-style assignment", "API_KEY=abcd1234efgh5678", "abcd1234efgh5678"],
    ["credentials in a URL", "postgres://majed:p4ssw0rd@db.example.com:5432/app", "p4ssw0rd"],
    [
      "a private key block",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----",
      "MIIEow",
    ],
  ];

  for (const [what, input, secret] of cases) {
    it(`strips ${what}`, () => {
      const out = redactSecrets(input);
      expect(out).not.toContain(secret);
      expect(out).toContain("REDACTED");
    });
  }

  it("leaves ordinary text alone", () => {
    const text = "Meeting with Parsa at 5pm about the SmartFil proposal. Token of thanks: flowers. https://example.com/a?b=1";
    expect(redactSecrets(text)).toBe(text);
  });

  it("keeps the label so the model knows something was removed", () => {
    expect(redactSecrets("password: hunter2hunter2")).toBe("password: [REDACTED]");
    expect(redactSecrets("postgres://majed:p4ssw0rd@db/app")).toBe("postgres://majed:[REDACTED]@db/app");
  });
});
