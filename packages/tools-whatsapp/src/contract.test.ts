import { describeToolContract, fakeHost } from "@assistant/mcp-server/testing";
import { createToolPackage } from "./index.js";

// Every tool in this package needs a sample input here.
describeToolContract(() => createToolPackage(fakeHost()), { samples: {} });
