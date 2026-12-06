import { describe, expect, it } from "vitest";
import { packageRouteProblems, type PackageRoute, type ToolPackage } from "./contract.js";
import { createDummyPackage } from "./dummy.js";

const handle: PackageRoute["handle"] = async () => new Response("ok");
const pkg = (name: string, routes?: PackageRoute[]): Pick<ToolPackage, "name" | "routes"> => ({ name, ...(routes ? { routes } : {}) });

describe("package routes contract", () => {
  it("package routes: a package without routes has no problems, so existing packages are unaffected", () => {
    expect(packageRouteProblems(pkg("gmail"))).toEqual([]);
    expect(packageRouteProblems(pkg("gmail", []))).toEqual([]);
    expect(packageRouteProblems(createDummyPackage())).toEqual([]);
  });

  it("package routes: GET and POST routes under /v1/<package name>/ are accepted", () => {
    const routes: PackageRoute[] = [
      { method: "POST", path: "/v1/voice/transcribe", handle },
      { method: "POST", path: "/v1/voice/speak", handle },
      { method: "GET", path: "/v1/voice/voices/installed-list", handle },
    ];
    expect(packageRouteProblems(pkg("voice", routes))).toEqual([]);
  });

  it("package routes: a path outside the package's own prefix is refused", () => {
    for (const path of ["/v1/drafts/approve", "/v1/gmail/send", "/health", "/v1/voice", "/v1/voice/", "v1/voice/speak", "/v2/voice/speak"]) {
      expect(packageRouteProblems(pkg("voice", [{ method: "POST", path, handle }])), path).toHaveLength(1);
    }
  });

  it("package routes: a path that could climb out, match many paths or carry a query is refused", () => {
    for (const path of ["/v1/voice/../drafts", "/v1/voice/*", "/v1/voice/:id", "/v1/voice/a//b", "/v1/voice/speak?x=1", "/v1/voice/Speak", "/v1/voice/speak/"]) {
      expect(packageRouteProblems(pkg("voice", [{ method: "POST", path, handle }])), path).toHaveLength(1);
    }
  });

  it("package routes: a method other than GET or POST is refused", () => {
    const route = { method: "DELETE", path: "/v1/voice/speak", handle } as unknown as PackageRoute;
    expect(packageRouteProblems(pkg("voice", [route]))).toEqual(["DELETE /v1/voice/speak: method must be GET or POST"]);
  });

  it("package routes: the same method and path twice is refused", () => {
    const route: PackageRoute = { method: "POST", path: "/v1/voice/speak", handle };
    expect(packageRouteProblems(pkg("voice", [route, route]))).toEqual(["POST /v1/voice/speak: registered twice"]);
  });

  it("package routes: a package whose name cannot be a path segment may not have routes", () => {
    expect(packageRouteProblems(pkg("Voice/../drafts", [{ method: "POST", path: "/v1/Voice/../drafts/x", handle }]))).toHaveLength(1);
  });
});
