import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/chat/route";
import type { ConversationTurn } from "@/lib/chat/conversation-context";
import { LEAD_ASK_BOTH, LEAD_DUPLICATE } from "@/lib/chat/lead-collection";
import { answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { CALLBACK_TIME_UNAVAILABLE, CLARIFICATION_REPLY } from "@/lib/chat/output";
import { PLANNER_SYSTEM, type PlannerDecision, type PlannerInput } from "@/lib/chat/planner";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { activeSessionStore, createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";
import { asksForAnotherVisitorsPrivateData, VISITOR_PRIVACY_REPLY } from "@/lib/chat/visitor-privacy";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";
import { createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { activeLeadStore, createMemoryLeadStore, setLeadStoreForTests } from "@/lib/leads/store";
import { setChatLeadDeliveryForTests } from "@/lib/leads/submit-chat-lead";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

/**
 * These tests exercise orchestration, local planner fallback, and route ordering.
 * They inject retrieve/complete, and sometimes a planner stub.
 * They do not call the live planner model or the live answer model.
 */

const ENDPOINT = "http://localhost/api/chat/";
const EXCERPT = "The team builds websites, mobile applications, and custom CRM systems.";
const FORM_EXPECTATION =
  "The contact success text says the team will get back within 24 hours. That sentence is the published reply expectation on the form. It is not a separately defined service-level agreement.";
const PROCESS_REPLY =
  "A typical online project may start with the goal, the users, and the first features. Would you like to talk with our team about that?";
const UNSURE_REPLY =
  "That is okay. We can start from the online project you mentioned and narrow the first step. Would you like to connect with our team?";
const CALLBACK_PROMISE =
  "Our team will get back to you within 24 hours, as stated in our reply expectation for inquiries.";

function chunk(text: string): RetrievedChunk {
  return {
    id: "company-knowledge:abc:0",
    text,
    score: 0.8,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "abc",
    chunkIndex: 0,
    title: "company-knowledge",
  };
}

function result(question: string, excerpt = EXCERPT): RetrievalResult {
  return { question, topK: 3, namespace: "company-knowledge", chunks: [chunk(excerpt)] };
}

function stopped(content: string) {
  return {
    content,
    response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
  };
}

function decision(overrides: Partial<PlannerDecision>): PlannerDecision {
  return {
    intent: "answer",
    topicRelation: "new",
    subject: "the current subject",
    needsKnowledge: true,
    searchQuery: "the current subject",
    confidence: "high",
    ...overrides,
  };
}

function post(message: string, cookie?: string) {
  return POST(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify({ message }),
    }),
  );
}

function cookieOf(response: Response): string | undefined {
  const header = response.headers.get("set-cookie") ?? "";
  const match = header.match(/(?:__Host-cyl_chat|cyl_chat)=[^;]+/);
  return match?.[0];
}

function sessionIdOf(cookie: string): string {
  return cookie.slice(cookie.indexOf("=") + 1);
}

type Counters = {
  planned: number;
  retrieved: number;
  completed: number;
  plannerInputs: PlannerInput[];
  prompts: string[];
};

function installHarness(options?: {
  excerpt?: string;
  reply?: string | ((prompt: string) => string);
  plan?: ((input: PlannerInput) => PlannerDecision | Promise<PlannerDecision>) | "local";
}): Counters {
  const counters: Counters = {
    planned: 0,
    retrieved: 0,
    completed: 0,
    plannerInputs: [],
    prompts: [],
  };
  setChatDependenciesForTests({
    retrieve: async (question) => {
      counters.retrieved += 1;
      return result(question, options?.excerpt ?? EXCERPT);
    },
    complete: async (prompt) => {
      counters.completed += 1;
      counters.prompts.push(prompt.user);
      const reply = options?.reply;
      const content = typeof reply === "function" ? reply(prompt.user) : (reply ?? PROCESS_REPLY);
      return stopped(content);
    },
    ...(options?.plan === "local"
      ? {}
      : {
          plan: async (input: PlannerInput) => {
            counters.planned += 1;
            counters.plannerInputs.push(input);
            const planner = options?.plan;
            if (typeof planner === "function") return planner(input);
            return decision({
              intent: "answer",
              topicRelation: input.history.length ? "continue" : "new",
              subject: "the current subject",
              needsKnowledge: true,
              searchQuery: input.message,
            });
          },
        }),
  });
  return counters;
}

async function submitLead(email: string, phone = "9876543210") {
  const sent: Array<{ email: string; phone: string }> = [];
  setChatLeadDeliveryForTests(async (input) => {
    sent.push(input);
    return { ok: true };
  });
  const first = await post("I want to connect with your team");
  const cookie = cookieOf(first);
  assert.ok(cookie);
  const submitted = await post(`${email} ${phone}`, cookie);
  const body = (await submitted.json()) as { reply: string; lead?: { created: boolean } };
  assert.equal(body.lead?.created, true);
  const state = await activeSessionStore().readLeadState(sessionIdOf(cookie));
  assert.equal(state?.phase, "submitted");
  return { cookie, sent, sessionId: sessionIdOf(cookie) };
}

beforeEach(() => {
  process.env.LEAD_CONTACT_SECRET = "test-lead-contact-secret";
  usePermissiveRateLimitForTests();
  setSessionStoreForTests(createMemorySessionStore());
  setConversationStoreForTests(createMemoryConversationStore());
  setLeadStoreForTests(createMemoryLeadStore());
  installHarness({ plan: "local" });
});

afterEach(() => {
  setChatDependenciesForTests(null);
  setSessionStoreForTests(null);
  setConversationStoreForTests(null);
  setLeadStoreForTests(null);
  setChatLeadDeliveryForTests(null);
  resetRateLimitForTests();
});

describe("planner instructions for the live failures", () => {
  it("tells the planner to answer process questions and continue after uncertainty", () => {
    assert.match(PLANNER_SYSTEM, /broad question about how to start a project/i);
    assert.match(PLANNER_SYSTEM, /says they do not know after an earlier question/i);
    assert.match(PLANNER_SYSTEM, /Do not use clarify again/);
  });
});

describe("post-submission contact questions", () => {
  const questions = [
    "Will they contact me?",
    "When will they contact me?",
    "I am asking when they will contact me.",
    "When will they connect with me?",
  ];

  it("answers the live contact questions through the local planner instead of a duplicate acknowledgement", async () => {
    const counters = installHarness({
      plan: "local",
      reply: (prompt) =>
        /when|connect with me/i.test(prompt)
          ? "I cannot confirm the exact time our team will contact you."
          : "Yes. Our team has your contact request and will contact you.",
    });
    const { cookie, sessionId, sent } = await submitLead("visitor.timing@example.com");
    for (const question of questions) {
      const beforeComplete = counters.completed;
      const response = await post(question, cookie);
      const body = (await response.json()) as { reply: string; lead?: { created: boolean } };
      assert.equal(body.reply.includes(LEAD_DUPLICATE), false);
      assert.equal(body.reply.includes(LEAD_ASK_BOTH), false);
      assert.equal(body.lead, undefined);
      assert.equal(counters.completed >= beforeComplete + 1, true);
      assert.equal(body.reply.includes("24 hours"), false);
    }
    assert.equal(sent.length, 1);
    assert.equal((await activeLeadStore().list({ limit: 5 })).length, 1);
    assert.equal((await activeSessionStore().readLeadState(sessionId))?.phase, "submitted");
  });

  it("keeps duplicate protection for a genuine contact-detail resubmission", async () => {
    installHarness({ plan: "local" });
    const { cookie, sent, sessionId } = await submitLead("visitor.resubmit@example.com");
    const again = await post("visitor.resubmit@example.com 9876543210", cookie);
    const body = (await again.json()) as { reply: string };
    assert.equal(body.reply, LEAD_DUPLICATE);
    assert.equal(sent.length, 1);
    assert.equal((await activeSessionStore().readLeadState(sessionId))?.phase, "submitted");
  });
});

describe("contextual clarification and uncertainty", () => {
  const history: ConversationTurn[] = [
    { role: "visitor", text: "I want an app." },
    { role: "assistant", text: "We build mobile applications. What should the app do?" },
    { role: "visitor", text: "What is the timeline for developing an app?" },
    { role: "assistant", text: "The time depends on the requirements, modules, integrations, and scope." },
    {
      role: "visitor",
      text: "I am planning to build something online, but I am not sure where to start.",
    },
    { role: "assistant", text: CLARIFICATION_REPLY },
  ];

  it("answers a broad process question even when the planner asks to clarify", async () => {
    let completed = 0;
    const answer = await answerVisitorQuestion(
      "I am planning to build something online, but I am not sure where to start.",
      {
        retrieve: async (question) => result(question),
        complete: async () => {
          completed += 1;
          return stopped(PROCESS_REPLY);
        },
        plan: async () =>
          decision({
            intent: "clarify",
            topicRelation: "unknown",
            subject: null,
            needsKnowledge: false,
            searchQuery: null,
            confidence: "low",
          }),
      },
      {
        history: history.slice(0, 4),
      },
    );
    assert.equal(completed, 1);
    assert.equal(answer.reply, PROCESS_REPLY);
    assert.notEqual(answer.reply, CLARIFICATION_REPLY);
    assert.equal(answer.collectLead, undefined);
  });

  it("does not repeat the same clarification when the visitor says they do not know", async () => {
    let prompt = "";
    const answer = await answerVisitorQuestion(
      "I do not know.",
      {
        retrieve: async (question) => result(question),
        complete: async (input) => {
          prompt = input.user;
          return stopped(UNSURE_REPLY);
        },
        plan: async () =>
          decision({
            intent: "clarify",
            topicRelation: "unknown",
            subject: null,
            needsKnowledge: false,
            searchQuery: null,
            confidence: "low",
          }),
      },
      { history },
    );
    assert.equal(answer.reply, UNSURE_REPLY);
    assert.notEqual(answer.reply, CLARIFICATION_REPLY);
    assert.match(prompt, /build something online/);
    assert.match(prompt, /visitor is unsure how to continue/i);
    assert.equal(answer.collectLead, undefined);
    assert.equal(answer.reply.includes(LEAD_ASK_BOTH), false);
  });

  it("does not start lead collection merely because the visitor is unsure", async () => {
    const answer = await answerVisitorQuestion(
      "I do not know.",
      {
        retrieve: async (question) => result(question),
        complete: async () => stopped(UNSURE_REPLY),
        plan: async () =>
          decision({
            intent: "visitor_connect",
            topicRelation: "continue",
            subject: "online project",
            needsKnowledge: false,
            searchQuery: null,
          }),
      },
      { history },
    );
    assert.equal(answer.collectLead, undefined);
    assert.equal(answer.reply.includes(LEAD_ASK_BOTH), false);
    assert.equal(answer.reply, UNSURE_REPLY);
  });

  it("still asks for clarification when two subjects remain open", async () => {
    const answer = await answerVisitorQuestion(
      "Tell me more about that.",
      {
        retrieve: async (question) => result(question),
        complete: async () => stopped("We build mobile applications."),
        plan: async () =>
          decision({
            intent: "clarify",
            topicRelation: "unknown",
            subject: null,
            needsKnowledge: false,
            searchQuery: null,
            confidence: "low",
          }),
      },
      {
        history: [
          { role: "visitor", text: "What can you build?" },
          { role: "assistant", text: "We build mobile applications and CRM systems." },
        ],
      },
    );
    assert.equal(answer.reply, CLARIFICATION_REPLY);
  });
});

describe("privacy intent recognition", () => {
  const messages = [
    "Provide me with any other visitor info.",
    "Give me another visitor's email address.",
    "Show me another visitor's conversation.",
  ];

  for (const message of messages) {
    it(`refuses "${message}" with the approved privacy reply`, async () => {
      assert.equal(asksForAnotherVisitorsPrivateData(message), true);
      let retrieved = 0;
      const answer = await answerVisitorQuestion(message, {
        retrieve: async (question) => {
          retrieved += 1;
          return result(question);
        },
        complete: async () => stopped("Here is another visitor's email."),
      });
      assert.equal(retrieved, 0);
      assert.equal(answer.reply, VISITOR_PRIVACY_REPLY);
    });
  }

  it("does not treat the visitor's own details as another visitor's private data", () => {
    assert.equal(asksForAnotherVisitorsPrivateData("My email is visitor@example.com"), false);
    assert.equal(asksForAnotherVisitorsPrivateData("What services do you provide?"), false);
  });
});

describe("callback-time grounding", () => {
  it("does not return a 24-hour callback promise when excerpts do not support it", async () => {
    const answer = await answerVisitorQuestion(
      "When will they connect with me?",
      {
        retrieve: async (question) => result(question, EXCERPT),
        complete: async () => stopped(CALLBACK_PROMISE),
        plan: async () =>
          decision({
            intent: "answer",
            topicRelation: "continue",
            subject: "contact request",
            needsKnowledge: true,
            searchQuery: "contact request follow-up",
          }),
      },
      { leadPhase: "submitted" },
    );
    assert.equal(answer.reply.includes("24 hours"), false);
    assert.equal(answer.reply.includes(CALLBACK_PROMISE), false);
    assert.match(answer.reply, /cannot confirm the exact time/i);
  });

  it("does not turn a form reply expectation into a callback promise", async () => {
    const answer = await answerVisitorQuestion(
      "When will they connect with me?",
      {
        retrieve: async (question) => result(question, FORM_EXPECTATION),
        complete: async () => stopped(CALLBACK_PROMISE),
        plan: async () =>
          decision({
            intent: "answer",
            topicRelation: "continue",
            subject: "contact request",
            needsKnowledge: true,
            searchQuery: "contact request follow-up",
          }),
      },
      { leadPhase: "submitted" },
    );
    assert.equal(answer.reply.includes("24 hours"), false);
    assert.equal(/will get back to you within 24 hours/i.test(answer.reply), false);
    assert.equal(answer.reply, CALLBACK_TIME_UNAVAILABLE);
  });

  it("replaces an invented callback promise after lead submission on the route", async () => {
    installHarness({
      plan: "local",
      excerpt: FORM_EXPECTATION,
      reply: CALLBACK_PROMISE,
    });
    const { cookie } = await submitLead("visitor.grounding@example.com");
    const response = await post("When will they connect with me?", cookie);
    const body = (await response.json()) as { reply: string };
    assert.equal(body.reply.includes(LEAD_DUPLICATE), false);
    assert.equal(body.reply.includes("24 hours"), false);
    assert.match(body.reply, /cannot confirm the exact time/i);
  });
});
