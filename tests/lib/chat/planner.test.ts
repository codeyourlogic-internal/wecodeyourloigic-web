import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  localPlannerDecision,
  parsePlannerDecision,
  planVisitorTurn,
  plannerUser,
  redactPlannerInput,
  type PlannerDecision,
  type PlannerInput,
} from "@/lib/chat/planner";

const VALID: PlannerDecision = {
  intent: "answer",
  topicRelation: "new",
  subject: "company services",
  needsKnowledge: true,
  searchQuery: "CodeYourLogic services",
  confidence: "high",
};

function input(overrides: Partial<PlannerInput> = {}): PlannerInput {
  return {
    message: "What services do you offer?",
    history: [],
    leadPhase: null,
    historyUnavailable: false,
    ...overrides,
  };
}

describe("planner parser", () => {
  it("accepts a complete valid decision", () => {
    assert.deepEqual(parsePlannerDecision(JSON.stringify(VALID), input()), VALID);
  });

  it("rejects malformed JSON", () => {
    assert.equal(parsePlannerDecision("I am not sure."), null);
    assert.equal(parsePlannerDecision("{intent:answer}"), null);
  });

  it("rejects extra fields and invalid enum values", () => {
    assert.equal(parsePlannerDecision(JSON.stringify({ ...VALID, reply: "We build websites." })), null);
    assert.equal(parsePlannerDecision(JSON.stringify({ ...VALID, intent: "lead" })), null);
    assert.equal(parsePlannerDecision(JSON.stringify({ ...VALID, topicRelation: "same" })), null);
    assert.equal(parsePlannerDecision(JSON.stringify({ ...VALID, confidence: "medium" })), null);
  });

  it("rejects a visitor-facing answer or personal contact details", () => {
    assert.equal(
      parsePlannerDecision(JSON.stringify({ ...VALID, subject: "We build websites for visitors." })),
      null,
    );
    assert.equal(
      parsePlannerDecision(JSON.stringify({ ...VALID, searchQuery: "email visitor@example.com" })),
      null,
    );
    assert.equal(
      parsePlannerDecision(JSON.stringify({ ...VALID, subject: "call 9876543210" })),
      null,
    );
  });

  it("rejects inconsistent combinations", () => {
    assert.equal(parsePlannerDecision(JSON.stringify({ ...VALID, needsKnowledge: true, searchQuery: null })), null);
    assert.equal(parsePlannerDecision(JSON.stringify({ ...VALID, needsKnowledge: false })), null);
    assert.equal(parsePlannerDecision(JSON.stringify({ ...VALID, confidence: "low" })), null);
    assert.equal(
      parsePlannerDecision(
        JSON.stringify({
          intent: "continue_lead",
          topicRelation: "continue",
          subject: null,
          needsKnowledge: false,
          searchQuery: null,
          confidence: "high",
        }),
        input({ leadPhase: null }),
      ),
      null,
    );
  });
});

describe("planner input protection", () => {
  it("redacts visitor email and phone numbers before the planner prompt", () => {
    const safe = redactPlannerInput(
      input({
        message: "My email is visitor@example.com and phone 9876543210",
        history: [{ role: "visitor", text: "Reach me at visitor@example.com" }],
      }),
    );
    const prompt = plannerUser(
      input({
        message: "My email is visitor@example.com and phone 9876543210",
        history: [{ role: "visitor", text: "Reach me at visitor@example.com" }],
      }),
    );
    assert.equal(safe.message.includes("visitor@example.com"), false);
    assert.equal(safe.message.includes("9876543210"), false);
    assert.equal(prompt.includes("visitor@example.com"), false);
    assert.equal(prompt.includes("9876543210"), false);
    assert.match(prompt, /leadPhase: none/);
  });
});

describe("planner fallback", () => {
  it("uses the local decision when planner JSON is unusable", async () => {
    const planned = await planVisitorTurn(input(), async () => "not json");
    assert.equal(planned.intent, "answer");
    assert.equal(planned.needsKnowledge, true);
  });

  it("clarifies a contextual follow-up when history is unavailable", async () => {
    const planned = await planVisitorTurn(
      input({ message: "Tell me more.", historyUnavailable: true }),
      async () =>
        JSON.stringify({
          intent: "answer",
          topicRelation: "continue",
          subject: "guessed topic",
          needsKnowledge: true,
          searchQuery: "guessed topic",
          confidence: "high",
        }),
    );
    assert.equal(planned.intent, "clarify");
    assert.equal(planned.confidence, "low");
  });

  it("does not treat I'm interested as a connect request", () => {
    const planned = localPlannerDecision(input({ message: "I'm interested." }));
    assert.notEqual(planned.intent, "visitor_connect");
    assert.notEqual(planned.intent, "continue_lead");
  });

  it("plans an ordinary answer after a lead is already submitted", () => {
    const planned = localPlannerDecision(
      input({ message: "When will the team contact me?", leadPhase: "submitted" }),
    );
    assert.equal(planned.intent, "answer");
    assert.notEqual(planned.intent, "visitor_connect");
    assert.notEqual(planned.intent, "continue_lead");
  });

  it("answers a broad process question instead of clarifying it", () => {
    const planned = localPlannerDecision(
      input({
        message: "I am planning to build something online, but I am not sure where to start.",
        history: [
          { role: "visitor", text: "I want an app." },
          { role: "assistant", text: "We build mobile applications." },
        ],
      }),
    );
    assert.equal(planned.intent, "answer");
    assert.notEqual(planned.intent, "clarify");
  });

  it("continues the earlier subject when the visitor says they do not know", () => {
    const planned = localPlannerDecision(
      input({
        message: "I do not know.",
        history: [
          { role: "visitor", text: "I am planning to build something online, but I am not sure where to start." },
          { role: "assistant", text: "Could you say a little more about what you want to know?" },
        ],
      }),
    );
    assert.equal(planned.intent, "answer");
    assert.notEqual(planned.intent, "clarify");
    assert.notEqual(planned.intent, "visitor_connect");
    assert.notEqual(planned.intent, "continue_lead");
  });

  it("still clarifies a short question that has no subject and no history", () => {
    const planned = localPlannerDecision(input({ message: "Tell me more." }));
    assert.equal(planned.intent, "clarify");
  });
});
