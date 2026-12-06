import { createDummyPackage, type Caller, type PackageRoute, type ToolPackage } from "@assistant/mcp-server";
import { describe, expect, it } from "vitest";
import { ADMIN_TOKEN, OTHER_ADMIN, OWNER, OWNER_TOKEN, testBrain } from "./testing/fakes.js";

/** A package with one route that records who called it and what they sent. */
function echoPackage(name = "echo", path = `/v1/${name}/say`) {
  const calls: Array<{ caller: Caller; body: string }> = [];
  const route: PackageRoute = {
    method: "POST",
    path,
    async handle(request, caller) {
      const body = await request.text();
      calls.push({ caller, body });
      return Response.json({ heard: body, role: caller.role });
    },
  };
  const pkg: ToolPackage = { name, tools: [], routes: [route] };
  return { pkg, calls };
}

const post = (api: ReturnType<typeof testBrain>["api"], path: string, token: string | undefined, body = "hello") =>
  api.request(path, {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "text/plain" },
    body,
  });

describe("package routes: only signed-in callers, only under the package's own path", () => {
  it("package route: a request with no token gets 401 and the package's handler never runs", async () => {
    const { pkg, calls } = echoPackage();
    const t = testBrain({ packages: [createDummyPackage(), pkg] });
    const response = await post(t.api, "/v1/echo/say", undefined);
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("package route: a request with a wrong token gets 401 and the package's handler never runs", async () => {
    const { pkg, calls } = echoPackage();
    const t = testBrain({ packages: [createDummyPackage(), pkg] });
    const response = await post(t.api, "/v1/echo/say", "not-a-real-token-not-a-real-token-0000");
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("package route: the owner's request reaches the handler with the owner as caller and the body intact", async () => {
    const { pkg, calls } = echoPackage();
    const t = testBrain({ packages: [createDummyPackage(), pkg] });
    const response = await post(t.api, "/v1/echo/say", OWNER_TOKEN, "merhaba");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ heard: "merhaba", role: "owner" });
    expect(calls).toEqual([{ caller: OWNER, body: "merhaba" }]);
  });

  it("package route: another admin's request reaches the handler as an admin, never as the owner", async () => {
    const { pkg, calls } = echoPackage();
    const t = testBrain({ packages: [createDummyPackage(), pkg] });
    const response = await post(t.api, "/v1/echo/say", ADMIN_TOKEN);
    expect(response.status).toBe(200);
    expect(calls.map((c) => c.caller)).toEqual([OTHER_ADMIN]);
  });

  it("package route: the wrong method on a package route is a 404, not a call", async () => {
    const { pkg, calls } = echoPackage();
    const t = testBrain({ packages: [createDummyPackage(), pkg] });
    const response = await t.api.request("/v1/echo/say", { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
    expect(response.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it("package route: a handler that throws gives a plain 500 without leaking the error text", async () => {
    const pkg: ToolPackage = {
      name: "boom",
      tools: [],
      routes: [{ method: "POST", path: "/v1/boom/go", handle: async () => Promise.reject(new Error("secret detail")) }],
    };
    const t = testBrain({ packages: [createDummyPackage(), pkg] });
    const response = await post(t.api, "/v1/boom/go", OWNER_TOKEN);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret detail");
  });

  it("package route: the brain refuses to start when a package's route sits outside /v1/<its name>/", () => {
    for (const path of ["/v1/drafts/steal", "/v1/other/say", "/health", "/v1/echo/../drafts"]) {
      const { pkg } = echoPackage("echo", path);
      expect(() => testBrain({ packages: [createDummyPackage(), pkg] }), path).toThrow(/will not mount/);
    }
  });

  it("package route: a package named after one of the brain's own paths cannot mount routes there", () => {
    for (const name of ["drafts", "chat", "status", "turns", "conversations"]) {
      const { pkg } = echoPackage(name);
      expect(() => testBrain({ packages: [pkg] }), name).toThrow(/belongs to the brain/);
    }
  });

  it("package route: the brain's own routes still answer when a package brings routes", async () => {
    const { pkg } = echoPackage();
    const t = testBrain({ packages: [createDummyPackage(), pkg] });
    expect((await t.call("GET", "/v1/status")).status).toBe(200);
    expect((await t.call("GET", "/v1/drafts")).status).toBe(200);
  });
});
