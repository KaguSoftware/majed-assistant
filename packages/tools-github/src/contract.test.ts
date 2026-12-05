import { describeToolContract } from "@assistant/mcp-server/testing";
import { createToolPackage } from "./index.js";
import { githubFixture } from "./testing/fake-github.js";

describeToolContract(async () => createToolPackage(await githubFixture().host()), {
  samples: {
    list_issues: { repo: "TouchPadel" },
    list_prs: {},
    repo_summary: { repo: "TouchPadel" },
  },
});
