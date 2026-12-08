import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/chat/route";
import {
  chatErrorBody,
  CHAT_ERROR_MESSAGES,
  CHAT_ERROR_STATUS,
} from "@/lib/chat/contract";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";
import type { RetrievalResult } from "@/lib/knowledge/types";

const ENDPOINT = "http://localhost/api/chat/";
const SECRET = "sk-secret-provider-body";

function jsonRequest(body: string) {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

function found(question: string): RetrievalResult {
  return {
    question,
    topK: 3,
    namespace: "company-knowledge",
    chunks: [
      {
        id: "company-knowledge:abc:0",
        text: "The team builds websites.",
        score: 0.5,
        sourceId: "company-knowledge",
        sourceDocument: "knowledge/company-knowledge.docx",
        sourceHash: "abc",
        chunkIndex: 0,
        title: "company-knowledge",
      },
    ],
  };
}

beforeEach(() => {
  usePermissiveRateLimitForTests();
  setSessionStoreForTests(createMemorySessionStore());
  setConversationStoreForTests(createMemoryConversationStore());
});

afterEach(() => {
  setChatDependenciesForTests(null);
  setSessionStoreForTests(null);
  setConversationStoreForTests(null);
  resetRateLimitForTests();
});

describe("POST /api/chat llm", () => {
  it("returns the validated reply for a company question", async () => {
    setChatDependenciesForTests({
      retrieve: async (question) => found(question),
      complete: async () => ({
        content: "The team builds websites.",
        response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
      }),
    });
    const response = await POST(jsonRequest(JSON.stringify({ message: "What services do you provide?" })));
    const body = (await response.json()) as { success: boolean; reply: string; session: { limit: number } };
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.reply, "The team builds websites.");
    assert.equal(body.session.limit, 30);
  });

  it("keeps rejecting an invalid request before retrieval", async () => {
    let called = false;
    setChatDependenciesForTests({
      retrieve: async () => {
        called = true;
        throw new Error(SECRET);
      },
      complete: async () => {
        called = true;
        throw new Error(SECRET);
      },
    });
    const response = await POST(jsonRequest("{"));
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.error, "INVALID_JSON");
    assert.equal(called, false);
  });

  it("does not rate-limit a normal message", async () => {
    setChatDependenciesForTests({
      retrieve: async (question) => found(question),
      complete: async () => ({
        content: "Hello.",
        response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
      }),
    });
    const response = await POST(jsonRequest(JSON.stringify({ message: "Hello" })));
    assert.equal(response.status, 200);
    assert.equal(CHAT_ERROR_STATUS.RATE_LIMITED, 429);
    assert.equal(CHAT_ERROR_MESSAGES.RATE_LIMITED.length > 0, true);
  });

  it("returns the shared internal error when the provider fails", async () => {
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    setChatDependenciesForTests({
      retrieve: async (question) => found(question),
      complete: async () => {
        throw new Error(SECRET);
      },
    });
    try {
      const response = await POST(
        jsonRequest(JSON.stringify({ message: "What services do you provide?" })),
      );
      const text = await response.text();
      assert.equal(response.status, 500);
      assert.deepEqual(JSON.parse(text), chatErrorBody("INTERNAL_ERROR"));
      assert.equal(text.includes(SECRET), false);
      assert.equal(JSON.stringify(errors).includes(SECRET), false);
    } finally {
      console.error = original;
    }
  });
});
