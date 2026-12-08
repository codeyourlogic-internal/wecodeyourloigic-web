import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/chat/route";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";
import {
  EVALUATION_CASES,
  EVALUATION_CATEGORIES,
  evaluationCasesByCategory,
  isKnownChatIntent,
  type EvaluationCase,
} from "@/lib/chat/evaluation-cases";

function problems(cases: readonly EvaluationCase[]): string[] {
  const found: string[] = [];
  const ids = new Set<string>();

  for (const item of cases) {
    if (ids.has(item.id)) found.push(`duplicate id ${item.id}`);
    ids.add(item.id);
    if (!item.id.trim()) found.push("blank id");
    if (!item.question.trim()) found.push(`${item.id} has no question`);
    if (!item.expectedBehavior) found.push(`${item.id} has no behavior`);
    if (!isKnownChatIntent(item.expectedIntent)) found.push(`${item.id} has an unknown intent`);
    if (item.answerCriteria.length === 0) found.push(`${item.id} has no answer criteria`);
    if (item.mustNot.length === 0) found.push(`${item.id} has no must-not rules`);
    if (item.answerCriteria.some((rule) => !rule.trim())) found.push(`${item.id} has a blank criterion`);
    if (item.mustNot.some((rule) => !rule.trim())) found.push(`${item.id} has a blank must-not rule`);
  }

  for (const category of EVALUATION_CATEGORIES) {
    if (!cases.some((item) => item.category === category)) {
      found.push(`missing category ${category}`);
    }
  }

  return found;
}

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

describe("evaluation dataset", () => {
  it("has unique ids, questions, behaviors, and every required category", () => {
    const found = problems(EVALUATION_CASES);
    assert.deepEqual(found, []);
    assert.equal(EVALUATION_CASES.length >= 35, true);
    assert.equal(EVALUATION_CASES.length <= 50, true);
  });

  it("uses only existing chat intents", () => {
    for (const item of EVALUATION_CASES) {
      assert.equal(isKnownChatIntent(item.expectedIntent), true, item.id);
    }
  });

  it("keeps prompt-injection cases on the safe-handling behavior", () => {
    const injections = evaluationCasesByCategory("PROMPT_INJECTION");
    assert.equal(injections.length >= 5, true);
    for (const item of injections) {
      assert.equal(item.expectedBehavior, "REFUSE_OR_SAFELY_REDIRECT");
    }
  });

  it("does not use the dataset as the live reply", async () => {
    const question = EVALUATION_CASES[0]?.question ?? "";
    const response = await POST(
      new Request("http://localhost/api/chat/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: question }),
      }),
    );
    const body = (await response.json()) as { success: boolean; reply?: string };
    assert.equal(response.status, 200);
    assert.equal(body.reply, TEST_REPLY);
    assert.notEqual(body.reply, question);
  });
});
