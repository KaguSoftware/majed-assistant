import { describeToolContract, fakeHost } from "@assistant/mcp-server/testing";
import { createWebPackage } from "./index.js";

const fetchFake: typeof fetch = async (input) => {
  const url = String(input);
  return url.includes("/search")
    ? new Response(JSON.stringify({ results: [{ title: "A", url: "https://example.com/a", content: "snippet" }] }))
    : new Response("<html><title>T</title><body><p>Hello</p></body></html>", { headers: { "content-type": "text/html" } });
};

describeToolContract(() => createWebPackage(fakeHost({ fetch: fetchFake }), { resolve: async () => ["93.184.216.34"] }), {
  samples: { web_search: { query: "pgvector rrf" }, web_fetch: { url: "https://example.com/a" } },
});
