import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/chat/route";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";

const TEST_REPLY = "Test reply.";

beforeEach(() => {
  usePermissiveRateLimitForTests();
  setSessionStoreForTests(createMemorySessionStore());
  setConversationStoreForTests(createMemoryConversationStore());
  setChatDependenciesForTests({
    retrieve: async (question) => ({
      question,
      topK: 3,
      namespace: "company-knowledge",
      chunks: [
        {
          id: "company-knowledge:abc:0",
          text: "Example excerpt.",
          score: 0.4,
          sourceId: "company-knowledge",
          sourceDocument: "knowledge/company-knowledge.docx",
          sourceHash: "abc",
          chunkIndex: 0,
          title: "company-knowledge",
        },
      ],
    }),
    complete: async () => ({
      content: TEST_REPLY,
      response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
    }),
  });
});

afterEach(() => {
  setChatDependenciesForTests(null);
  setSessionStoreForTests(null);
  setConversationStoreForTests(null);
  resetRateLimitForTests();
});

describe("chatbot regression", () => {
  it("returns the orchestrated reply instead of the historical placeholder", async () => {
    const response = await POST(
      new Request("http://localhost/api/chat/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "What services do you offer?" }),
      }),
    );
    const body = (await response.json()) as { success: boolean; reply?: string };
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.reply, TEST_REPLY);
  });

  it("keeps Pinecone and the chat SDK off the browser client and the route file", () => {
    const browserFiles = [
      "src/components/chat/ChatWidget.tsx",
      "src/components/chat/ChatLeadForm.tsx",
      "src/lib/chat/client.ts",
    ];
    for (const file of browserFiles) {
      const source = readFileSync(file, "utf8");
      assert.equal(source.includes("lib/knowledge"), false, file);
      assert.equal(source.includes("@pinecone-database"), false, file);
      assert.equal(source.includes("@langchain/openai"), false, file);
    }
    const route = readFileSync("src/app/api/chat/route.ts", "utf8");
    assert.equal(route.includes("answerForRoute"), true);
    assert.equal(route.includes("@pinecone-database"), false);
    assert.equal(route.includes("@langchain/openai"), false);
    assert.equal(route.includes("STUB_REPLY"), false);
  });
});

