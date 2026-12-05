import { describeToolContract, fakeHost } from "@assistant/mcp-server/testing";
import { afterAll } from "vitest";
import { createWhatsAppPackage } from "./index.js";
import { openWhatsAppReader } from "./reader.js";
import { createFixtureDb } from "./testing/fixture-db.js";

const fixture = createFixtureDb();
afterAll(() => fixture.close());

describeToolContract(
  () => createWhatsAppPackage(fakeHost(), { openReader: () => openWhatsAppReader(fixture.path), push: undefined }),
  {
    samples: {
      whatsapp_unread: {},
      whatsapp_chat: { chat: "Parsa" },
      whatsapp_search: { text: "invoice" },
      whatsapp_draft: { chat: "Parsa", text: "On it, sending the invoice today" },
    },
  },
);
