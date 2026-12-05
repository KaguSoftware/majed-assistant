import { describeToolContract } from "@assistant/mcp-server/testing";
import { createToolPackage } from "./index.js";
import { kaguosFixture, SAMPLES } from "./testing/fixtures.js";

describeToolContract(() => createToolPackage(kaguosFixture().host()), { samples: SAMPLES });
