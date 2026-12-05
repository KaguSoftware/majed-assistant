import { describeToolContract } from "@assistant/mcp-server/testing";
import { fakeGoogle, INBOX } from "./fake-gmail.js";
import { createGmailPackage } from "./index.js";

const google = fakeGoogle({ personal: INBOX });

describeToolContract(() => createGmailPackage(google.host()), {
  samples: {
    gmail_search_mail: { query: "invoice", account: "personal" },
    gmail_read_thread: { account: "personal", threadId: "1a2b3c" },
    gmail_draft_reply: { account: "personal", threadId: "1a2b3c", body: "Will do." },
  },
});
