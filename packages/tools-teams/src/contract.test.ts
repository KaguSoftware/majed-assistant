import { describeToolContract } from "@assistant/mcp-server/testing";
import { createTeamsPackage } from "./index.js";
import { fakeTeams } from "./fake-graph.js";

// Every tool in this package needs a sample input here.
describeToolContract(() => createTeamsPackage(fakeTeams().host()), {
  samples: {
    teams_activity: { days: 1 },
    teams_assignments: {},
    teams_files: { team: "SEN3999" },
    teams_draft_message: { chat: "SmartFil", message: "I'll send my part tonight." },
  },
});
