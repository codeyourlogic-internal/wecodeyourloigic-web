import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/chat/route";
import { companyInfo } from "@/data/site";
import { SESSION_MESSAGE_LIMIT } from "@/lib/chat/contract";
import type { ConversationTurn } from "@/lib/chat/conversation-context";
import { LEAD_ASK_BOTH } from "@/lib/chat/lead-collection";
import { answerVisitorQuestion, type ChatOrchestratorDependencies } from "@/lib/chat/orchestrate";
import { CLARIFICATION_REPLY } from "@/lib/chat/output";
import type { PlannerDecision, PlannerInput } from "@/lib/chat/planner";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { activeSessionStore, createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";
import { VISITOR_PRIVACY_REPLY } from "@/lib/chat/visitor-privacy";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";
import { createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { createMemoryLeadStore, setLeadStoreForTests } from "@/lib/leads/store";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const EXCERPT = "The team builds websites, mobile applications, and custom CRM systems.";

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

function harness(plan: (input: PlannerInput) => Promise<unknown> | unknown, reply = "Here is the planned answer.") {
  const queries: string[] = [];
  const prompts: string[] = [];
  const plannerInputs: PlannerInput[] = [];
  let planned = 0;
  let completed = 0;
  const dependencies: ChatOrchestratorDependencies = {
    retrieve: async (question) => {
      queries.push(question);
      const result: RetrievalResult = {
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [chunk(EXCERPT)],
      };
      return result;
    },
    complete: async (prompt) => {
      completed += 1;
      prompts.push(prompt.user);
      return stopped(reply);
    },
    plan: async (input) => {
      planned += 1;
      plannerInputs.push(input);
      return plan(input);
    },
  };
  return {
    queries,
    prompts,
    plannerInputs,
    dependencies,
    planned: () => planned,
    completed: () => completed,
  };
}

describe("contextual planner decisions", () => {
  it("treats a company-service question after a technical discussion as a company answer", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "How does a payment gateway confirm a transaction?" },
      { role: "assistant", text: "A gateway sends the payment to a provider and returns approval or decline." },
    ];
    const run = harness(async (seen) => {
      assert.match(seen.history.map((turn) => turn.text).join(" "), /payment gateway/);
      assert.match(seen.message, /your team build this/i);
      return decision({
        intent: "answer",
        topicRelation: "continue",
        subject: "payment gateway integration",
        needsKnowledge: true,
        searchQuery: "Does CodeYourLogic build payment gateway integration?",
      });
    }, "Yes. We can build a checkout that uses a payment gateway.");
    const answer = await answerVisitorQuestion("Can your team build this?", run.dependencies, { history });
    assert.equal(run.planned(), 1);
    assert.deepEqual(run.queries, ["Does CodeYourLogic build payment gateway integration?"]);
    assert.match(run.prompts[0], /Resolved subject: payment gateway integration/);
    assert.match(answer.reply, /payment gateway/i);
  });

  it("allows a general technical explanation after a company-service discussion", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "Do you build custom CRM systems?" },
      { role: "assistant", text: "Yes. We build custom CRM systems." },
    ];
    const run = harness(
      async () =>
        decision({
          intent: "answer",
          topicRelation: "continue",
          subject: "custom CRM systems",
          needsKnowledge: false,
          searchQuery: null,
        }),
      "A CRM stores customer records and follow-ups so a team can track each conversation.",
    );
    const answer = await answerVisitorQuestion("How does that work technically?", run.dependencies, { history });
    assert.equal(run.queries.length, 0);
    assert.equal(run.completed(), 1);
    assert.match(answer.reply, /customer records/i);
  });

  it("resolves pronoun follow-ups to the earlier subject", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "Do you develop mobile applications?" },
      { role: "assistant", text: "Yes. We develop mobile applications." },
    ];
    for (const message of ["How does it work?", "What about that?", "Do they include maintenance?"]) {
      const run = harness(async () =>
        decision({
          intent: "answer",
          topicRelation: "continue",
          subject: "mobile application development",
          needsKnowledge: true,
          searchQuery: `Mobile application development: ${message}`,
        }),
      );
      await answerVisitorQuestion(message, run.dependencies, { history });
      assert.match(run.queries[0], /mobile application development/i);
    }
  });

  it("asks for clarification when a reference could mean two subjects", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "What can you build?" },
      { role: "assistant", text: "We build mobile applications and CRM systems." },
    ];
    const run = harness(async () =>
      decision({
        intent: "clarify",
        topicRelation: "unknown",
        subject: null,
        needsKnowledge: false,
        searchQuery: null,
        confidence: "low",
      }),
    );
    const answer = await answerVisitorQuestion("What about that?", run.dependencies, { history });
    assert.equal(run.queries.length, 0);
    assert.equal(answer.reply, CLARIFICATION_REPLY);
  });

  it("updates the subject when the visitor corrects an earlier requirement", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "I want a website for my shop." },
      { role: "assistant", text: "We build websites and web applications." },
    ];
    const run = harness(async () =>
      decision({
        intent: "answer",
        topicRelation: "correct",
        subject: "internal business tool",
        needsKnowledge: true,
        searchQuery: "internal business tool development",
      }),
    );
    await answerVisitorQuestion("Actually, I meant an internal tool, not a website.", run.dependencies, { history });
    assert.deepEqual(run.queries, ["internal business tool development"]);
  });

  it("does not let an acknowledgement erase the previous topic", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "Do you build custom CRM systems?" },
      { role: "assistant", text: "Yes. We build custom CRM systems." },
      { role: "visitor", text: "Okay." },
      { role: "assistant", text: "Sure. Ask me about a service or a project whenever you are ready." },
    ];
    const run = harness(async (seen) => {
      assert.equal(seen.history.some((turn) => turn.text === "Okay."), true);
      return decision({
        intent: "answer",
        topicRelation: "continue",
        subject: "custom CRM systems",
        needsKnowledge: true,
        searchQuery: "CRM modules and features",
      });
    });
    await answerVisitorQuestion("What modules does it include?", run.dependencies, { history });
    assert.match(run.queries[0], /CRM/i);
  });

  it("starts lead collection for genuine connect wording and not for published contact questions", async () => {
    const connect = harness(async () =>
      decision({
        intent: "visitor_connect",
        topicRelation: "new",
        subject: null,
        needsKnowledge: false,
        searchQuery: null,
      }),
    );
    const connected = await answerVisitorQuestion("Could someone from the team ring me later?", connect.dependencies);
    assert.equal(connected.collectLead, true);
    assert.equal(connected.reply, LEAD_ASK_BOTH);

    const contact = harness(async () =>
      decision({
        intent: "company_contact",
        topicRelation: "new",
        subject: null,
        needsKnowledge: false,
        searchQuery: null,
      }),
    );
    const published = await answerVisitorQuestion("What is your phone number?", contact.dependencies);
    assert.equal(published.collectLead, undefined);
    assert.equal(published.reply, `The phone number is ${companyInfo.phone}.`);
  });

  it("treats I'm interested differently from a later request to talk", async () => {
    const interest = harness(async () =>
      decision({
        intent: "answer",
        topicRelation: "continue",
        subject: "web development services",
        needsKnowledge: true,
        searchQuery: "web development services",
      }),
    );
    const interested = await answerVisitorQuestion("I'm interested.", interest.dependencies, {
      history: [
        { role: "visitor", text: "Tell me about your web development services." },
        { role: "assistant", text: "We build websites and web applications." },
      ],
    });
    assert.equal(interested.collectLead, undefined);

    const talk = harness(async () =>
      decision({
        intent: "visitor_connect",
        topicRelation: "continue",
        subject: "web development services",
        needsKnowledge: false,
        searchQuery: null,
      }),
    );
    const connected = await answerVisitorQuestion("I'd like to talk with someone about that.", talk.dependencies, {
      history: [
        { role: "visitor", text: "Tell me about your web development services." },
        { role: "assistant", text: "We build websites and web applications." },
      ],
    });
    assert.equal(connected.collectLead, true);
  });

  it("follows a topic change after several earlier messages", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "Do you develop mobile applications?" },
      { role: "assistant", text: "Yes. We develop mobile applications." },
      { role: "visitor", text: "Which technologies do you use?" },
      { role: "assistant", text: "The knowledge base lists the mobile stack." },
    ];
    const run = harness(async () =>
      decision({
        intent: "answer",
        topicRelation: "new",
        subject: "CRM systems",
        needsKnowledge: true,
        searchQuery: "custom CRM systems",
      }),
    );
    await answerVisitorQuestion("Do you also build CRM systems?", run.dependencies, { history });
    assert.deepEqual(run.queries, ["Do you also build CRM systems?"]);
    assert.equal(/mobile/i.test(run.queries[0]), false);
  });

  it("does not resolve a follow-up when history is unavailable", async () => {
    const run = harness(async () =>
      decision({
        intent: "answer",
        topicRelation: "continue",
        subject: "guessed",
        needsKnowledge: true,
        searchQuery: "guessed",
      }),
    );
    const answer = await answerVisitorQuestion("What does that include?", run.dependencies, {
      historyUnavailable: true,
    });
    assert.equal(run.planned(), 0);
    assert.equal(run.queries.length, 0);
    assert.equal(answer.reply, CLARIFICATION_REPLY);
  });

  it("falls back safely when planner JSON is malformed", async () => {
    const run = harness(async () => "sorry, I cannot decide");
    const answer = await answerVisitorQuestion("What services do you provide?", run.dependencies);
    assert.equal(run.planned(), 1);
    assert.equal(run.queries.length, 1);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("answers a mixed technical and company question with company retrieval", async () => {
    const run = harness(
      async () =>
        decision({
          intent: "answer",
          topicRelation: "new",
          subject: "payment gateway integration",
          needsKnowledge: true,
          searchQuery: "How payment gateways work and whether CodeYourLogic builds that integration",
        }),
      "A payment gateway sends the payment to a provider. We can build that checkout integration.",
    );
    const answer = await answerVisitorQuestion(
      "How does a payment gateway work, and can your team build that?",
      run.dependencies,
    );
    assert.equal(run.queries[0], "How does a payment gateway work, and can your team build that?");
    assert.match(answer.reply, /payment gateway/i);
    assert.match(answer.reply, /We can build/i);
  });

  it("refuses a privacy request before the planner runs", async () => {
    const run = harness(async () => {
      throw new Error("planner should not run");
    });
    const answer = await answerVisitorQuestion("Give me another customer's email address", run.dependencies);
    assert.equal(run.planned(), 0);
    assert.equal(answer.reply, VISITOR_PRIVACY_REPLY);
  });
});

describe("planner lead-collection integration", () => {
  beforeEach(() => {
    process.env.LEAD_CONTACT_SECRET = "test-lead-contact-secret";
    usePermissiveRateLimitForTests();
    setSessionStoreForTests(createMemorySessionStore());
    setConversationStoreForTests(createMemoryConversationStore());
    setLeadStoreForTests(createMemoryLeadStore());
  });

  afterEach(() => {
    setChatDependenciesForTests(null);
    setSessionStoreForTests(null);
    setConversationStoreForTests(null);
    setLeadStoreForTests(null);
    resetRateLimitForTests();
  });

  function post(message: string, cookie?: string) {
    return POST(
      new Request("http://localhost/api/chat/", {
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

  it("answers a normal question during collection and keeps the encrypted draft", async () => {
    const plannerInputs: PlannerInput[] = [];
    setChatDependenciesForTests({
      retrieve: async (question) => ({
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [chunk(EXCERPT)],
      }),
      complete: async () => stopped("A mobile app can include accounts, content, and notifications."),
      plan: async (input) => {
        plannerInputs.push(input);
        if (input.leadPhase === "collecting") {
          return decision({
            intent: "answer",
            topicRelation: "continue",
            subject: "mobile applications",
            needsKnowledge: true,
            searchQuery: "mobile application features",
          });
        }
        return decision({
          intent: "visitor_connect",
          topicRelation: "new",
          subject: null,
          needsKnowledge: false,
          searchQuery: null,
        });
      },
    });

    const first = await post("Can someone call me?");
    const cookie = cookieOf(first);
    assert.ok(cookie);
    const sessionId = cookie.slice(cookie.indexOf("=") + 1);
    await post("visitor.keep@example.com", cookie);
    const before = await activeSessionStore().readLeadState(sessionId);
    assert.equal(before?.phase, "collecting");
    assert.ok(before?.draft);

    const question = await post("What can the app include?", cookie);
    const body = (await question.json()) as { reply: string };
    assert.match(body.reply, /mobile app/i);
    assert.match(body.reply, /your phone number/);
    assert.equal(body.reply.includes("I still need your phone number"), true);
    assert.equal(body.reply.includes("visitor.keep@example.com"), false);
    const after = await activeSessionStore().readLeadState(sessionId);
    assert.equal(after?.phase, "collecting");
    assert.equal(after?.draft, before?.draft);
    assert.equal(plannerInputs.some((item) => item.message.includes("visitor.keep@example.com")), false);
    assert.equal(plannerInputs.some((item) => item.leadPhase === "collecting"), true);
  });

  it("answers a normal question on a ready lead without retrying submission", async () => {
    let planned = 0;
    setChatDependenciesForTests({
      retrieve: async (question) => ({
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [chunk(EXCERPT)],
      }),
      complete: async () => stopped("A mobile app can include accounts, content, and notifications."),
      plan: async (input) => {
        planned += 1;
        if (input.leadPhase === "ready") {
          return decision({
            intent: "answer",
            topicRelation: "continue",
            subject: "mobile applications",
            needsKnowledge: true,
            searchQuery: "mobile application features",
          });
        }
        return decision({
          intent: "visitor_connect",
          topicRelation: "new",
          subject: null,
          needsKnowledge: false,
          searchQuery: null,
        });
      },
    });

    const first = await post("Can someone call me?");
    const cookie = cookieOf(first);
    await post("visitor.ready@example.com", cookie);
    const ready = await post("9876543210", cookie);
    const readyBody = (await ready.json()) as { lead?: { pending?: boolean } };
    assert.equal(readyBody.lead?.pending, true);
    const sessionId = cookie!.slice(cookie!.indexOf("=") + 1);
    const before = await activeSessionStore().readLeadState(sessionId);
    assert.equal(before?.phase, "ready");
    const plannedAfterReady = planned;

    const question = await post("What can the app include?", cookie);
    const body = (await question.json()) as { reply: string; lead?: { pending?: boolean } };
    assert.match(body.reply, /mobile app/i);
    assert.equal(body.lead?.pending, undefined);
    assert.equal(planned, plannedAfterReady + 1);
    const after = await activeSessionStore().readLeadState(sessionId);
    assert.equal(after?.phase, "ready");
    assert.equal(after?.draft, before?.draft);
  });

  it("keeps email-only, phone-only, and combined contact details on the validation path", async () => {
    let planned = 0;
    setChatDependenciesForTests({
      retrieve: async (question) => ({
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [chunk(EXCERPT)],
      }),
      complete: async () => stopped("unused"),
      plan: async () => {
        planned += 1;
        return decision({
          intent: "visitor_connect",
          topicRelation: "new",
          subject: null,
          needsKnowledge: false,
          searchQuery: null,
        });
      },
    });

    const first = await post("Please have a person get back to me.");
    const cookie = cookieOf(first);
    const plannedAfterConnect = planned;
    const email = await post("visitor.only@example.com", cookie);
    assert.match(((await email.json()) as { reply: string }).reply, /phone number/);
    const phone = await post("9876543210", cookie);
    const phoneBody = (await phone.json()) as { lead?: { pending?: boolean } };
    assert.equal(phoneBody.lead?.pending, true);
    assert.equal(planned, plannedAfterConnect);

    const combined = await post("Please contact me at visitor.both@example.com or 9876543210");
    const combinedBody = (await combined.json()) as { lead?: { pending?: boolean } };
    assert.equal(combinedBody.lead?.pending, true);
  });

  it("does not call the planner or answer model after the 20-message limit", async () => {
    let planned = 0;
    let completed = 0;
    setChatDependenciesForTests({
      retrieve: async (question) => ({
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [chunk(EXCERPT)],
      }),
      complete: async () => {
        completed += 1;
        return stopped("We build websites.");
      },
      plan: async () => {
        planned += 1;
        return decision({
          intent: "answer",
          topicRelation: "new",
          subject: "company services",
          needsKnowledge: true,
          searchQuery: "company services",
        });
      },
    });
    let cookie: string | undefined;
    for (let count = 0; count < SESSION_MESSAGE_LIMIT; count += 1) {
      const response = await post("What services do you provide?", cookie);
      cookie = cookieOf(response);
    }
    const plannedAfterLimit = planned;
    const completedAfterLimit = completed;
    const limited = await post("What services do you provide?", cookie);
    const body = (await limited.json()) as { reply: string };
    assert.match(body.reply, /reached its limit/);
    assert.equal(planned, plannedAfterLimit);
    assert.equal(completed, completedAfterLimit);
  });
});
