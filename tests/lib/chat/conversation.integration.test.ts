import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { companyInfo } from "@/data/site";
import type { ChatOpenAI } from "@langchain/openai";
import {
  contextualizeFollowUp,
  HISTORY_MESSAGE_LIMIT,
  parseContextDecision,
  type ConversationTurn,
} from "@/lib/chat/conversation-context";
import { answerVisitorQuestion, type ChatOrchestratorDependencies } from "@/lib/chat/orchestrate";
import { CLARIFICATION_REPLY, MISSING_CONTEXT_REPLY } from "@/lib/chat/output";
import { answerForRouteDetails, setChatDependenciesForTests } from "@/lib/chat/runtime";
import {
  createMemoryConversationStore,
  setConversationStoreForTests,
  type ConversationStore,
} from "@/lib/conversations/store";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const EXCERPT = "The team builds websites and mobile applications.";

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

function harness(reply = "Here is what the company knowledge says.", excerpt = EXCERPT) {
  const queries: string[] = [];
  const prompts: Array<{ system: string; user: string }> = [];
  const dependencies: ChatOrchestratorDependencies = {
    retrieve: async (question) => {
      queries.push(question);
      const result: RetrievalResult = {
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: excerpt ? [chunk(excerpt)] : [],
      };
      return result;
    },
    complete: async (prompt) => {
      prompts.push(prompt);
      return stopped(reply);
    },
  };
  return { queries, prompts, dependencies };
}

afterEach(() => {
  setChatDependenciesForTests(null);
  setConversationStoreForTests(null);
});

async function converse(lines: string[], dependencies: ChatOrchestratorDependencies) {
  let history: ConversationTurn[] = [];
  const answers = [];
  for (const message of lines) {
    const answer = await answerVisitorQuestion(message, dependencies, { history });
    answers.push(answer);
    history = [
      ...history,
      { role: "visitor", text: message },
      { role: "assistant", text: answer.reply },
    ];
  }
  return { answers, history };
}

describe("multi-turn conversation orchestration", () => {
  it("follows services across tell me more and an example", async () => {
    const { queries, prompts, dependencies } = harness();
    await converse(
      ["What services do you offer?", "Tell me more.", "Give me an example."],
      dependencies,
    );
    assert.equal(queries[0], "What services do you offer?");
    assert.match(queries[1], /more detail/i);
    assert.match(queries[1], /services/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /services/i);
    assert.equal(/crm|mobile|e-commerce/i.test(queries[1]), false);
    assert.equal(/crm|mobile|e-commerce/i.test(queries[2]), false);
    assert.match(prompts[2].user, /What services do you offer\?/);
    assert.match(prompts[2].user, /Tell me more\./);
    assert.match(prompts[2].user, /Visitor question:\nGive me an example\./);
  });

  it("retrieves mobile technologies for a follow-up", async () => {
    const { queries, prompts, dependencies } = harness();
    await converse(["Do you develop mobile applications?", "Which technologies do you use?"], dependencies);
    assert.equal(queries[0], "Do you develop mobile applications?");
    assert.match(queries[1], /technolog/i);
    assert.match(queries[1], /mobile/i);
    assert.equal(/website|crm|e-commerce/i.test(queries[1]), false);
    assert.match(prompts[1].user, /Do you develop mobile applications\?/);
    assert.match(prompts[1].user, /not a verified company fact/);
  });

  it("retrieves e-commerce features for a follow-up", async () => {
    const { queries, dependencies } = harness();
    await converse(["I want an e-commerce application.", "What features can it have?"], dependencies);
    assert.equal(queries[0], "I want an e-commerce application.");
    assert.match(queries[1], /feature/i);
    assert.match(queries[1], /e-commerce/i);
    assert.equal(/mobile|crm/i.test(queries[1]), false);
  });

  it("keeps CRM as the subject for a module follow-up", async () => {
    const { queries, dependencies } = harness();
    await converse(["I want a CRM for my business.", "What modules does it include?"], dependencies);
    assert.equal(queries[0], "I want a CRM for my business.");
    assert.match(queries[1], /module/i);
    assert.match(queries[1], /CRM/i);
    assert.equal(/mobile|e-commerce|services offered/i.test(queries[1]), false);
  });

  it("understands pricing as the previous service topic and does not invent a price", async () => {
    const { queries, prompts, dependencies } = harness("The price is $5000.");
    const { answers } = await converse(["What services do you provide?", "What about pricing?"], dependencies);
    assert.match(queries[1], /pricing/i);
    assert.match(queries[1], /services/i);
    assert.equal(answers[1].reply.includes("$5000"), false);
    assert.equal(answers[1].reply.includes("5000"), false);
    assert.match(answers[1].reply, /pricing/i);
    assert.match(answers[1].reply, /services/i);
    assert.match(prompts[1].user, /What services do you provide\?/);
    assert.match(prompts[1].user, /Visitor question:\nWhat about pricing\?/);
  });

  it("switches from mobile technologies to website technologies", async () => {
    const { queries, dependencies } = harness();
    await converse(
      [
        "Do you develop mobile applications?",
        "Which technologies do you use?",
        "Do you also develop websites?",
        "What technologies do you use for that?",
      ],
      dependencies,
    );
    assert.match(queries[1], /mobile/i);
    assert.equal(/web/i.test(queries[1]), false);
    assert.equal(queries[2], "Do you also develop websites?");
    assert.match(queries[3], /technolog/i);
    assert.match(queries[3], /web/i);
    assert.equal(/mobile/i.test(queries[3]), false);
  });

  it("moves from services to web technologies and then answers a contact question directly", async () => {
    const { queries, dependencies } = harness();
    const { answers } = await converse(
      [
        "What services do you offer?",
        "Tell me more.",
        "Give me an example.",
        "I want to know about your web development services.",
        "What technologies do you use?",
        "What is your contact number?",
      ],
      dependencies,
    );
    assert.match(queries[1], /services/i);
    assert.match(queries[2], /services/i);
    assert.equal(queries[3], "I want to know about your web development services.");
    assert.match(queries[4], /web/i);
    assert.match(queries[4], /technolog/i);
    assert.equal(/mobile/i.test(queries[4]), false);
    assert.equal(queries.length, 5);
    assert.equal(answers[5].reply, `The phone number is ${companyInfo.phone}.`);
    assert.equal(answers[5].reply.includes("not available"), false);
  });

  it("isolates follow-ups to the session that owns the history", async () => {
    const store = createMemoryConversationStore();
    setConversationStoreForTests(store);
    const { queries, dependencies } = harness();
    setChatDependenciesForTests(dependencies);
    const generation = "generation-a";
    await store.persistTurn({
      sessionId: "session-mobile",
      generation,
      turnId: randomUUID(),
      visitorText: "Do you develop mobile applications?",
      assistantText: "We develop mobile applications.",
      intent: "SERVICES",
    });
    await store.persistTurn({
      sessionId: "session-crm",
      generation,
      turnId: randomUUID(),
      visitorText: "I want a CRM for my business.",
      assistantText: "We can build a CRM.",
      intent: "SERVICES",
    });
    await answerForRouteDetails("Which technologies do you use?", {
      sessionId: "session-mobile",
      generation,
    });
    await answerForRouteDetails("What modules does it include?", {
      sessionId: "session-crm",
      generation,
    });
    assert.match(queries[0], /mobile/i);
    assert.equal(/CRM/i.test(queries[0]), false);
    assert.match(queries[1], /CRM/i);
    assert.equal(/mobile/i.test(queries[1]), false);
  });

  it("does not inherit history in a new session or a new generation", async () => {
    const store = createMemoryConversationStore();
    setConversationStoreForTests(store);
    const { queries, prompts, dependencies } = harness();
    setChatDependenciesForTests(dependencies);
    await store.persistTurn({
      sessionId: "session-old",
      generation: "generation-old",
      turnId: randomUUID(),
      visitorText: "I want a CRM for my business.",
      assistantText: "CRM_ONLY_MARKER",
      intent: "SERVICES",
    });
    await answerForRouteDetails("What services do you offer?", {
      sessionId: "session-new",
      generation: "generation-new",
    });
    await answerForRouteDetails("What services do you offer?", {
      sessionId: "session-old",
      generation: "generation-reset",
    });
    assert.equal(queries[0], "What services do you offer?");
    assert.equal(queries[1], "What services do you offer?");
    assert.equal(prompts[0].user.includes("CRM_ONLY_MARKER"), false);
    assert.equal(prompts[1].user.includes("CRM_ONLY_MARKER"), false);
    assert.equal(prompts[0].user.includes("Previous visitor message"), false);
  });

  it("limits history and keeps retrieval on the latest topic", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "FIRST_TOKEN tell me about mobile applications" },
      { role: "assistant", text: "FIRST_TOKEN mobile answer" },
    ];
    for (let index = 0; index < 12; index += 1) {
      history.push({ role: "visitor", text: `OLD_TOPIC_TOKEN mobile update ${index}` });
      history.push({ role: "assistant", text: `OLD_TOPIC_TOKEN mobile reply ${index}` });
    }
    history.push({ role: "visitor", text: "I want a website for my business." });
    history.push({ role: "assistant", text: "We build websites." });
    const { queries, prompts, dependencies } = harness();
    await answerVisitorQuestion("What technologies do you use?", dependencies, { history });
    assert.match(queries[0], /web/i);
    assert.match(queries[0], /technolog/i);
    assert.equal(queries[0].includes("FIRST_TOKEN"), false);
    assert.equal(/mobile/i.test(queries[0]), false);
    assert.equal(prompts[0].user.includes("FIRST_TOKEN"), false);
    const labels = prompts[0].user.match(/Previous (?:visitor|assistant) message/g) ?? [];
    assert.equal(labels.length <= HISTORY_MESSAGE_LIMIT, true);
    assert.equal(labels.length < history.length, true);

    const huge = `HUGE_OLD_TOPIC ${"mobile ".repeat(400)}`;
    const { queries: charQueries, prompts: charPrompts, dependencies: charDeps } = harness();
    await answerVisitorQuestion("What technologies do you use?", charDeps, {
      history: [
        { role: "visitor", text: huge },
        { role: "assistant", text: "A short mobile reply." },
        { role: "visitor", text: "I want a website for my business." },
        { role: "assistant", text: "We build websites." },
      ],
    });
    assert.match(charQueries[0], /web/i);
    assert.equal(charPrompts[0].user.includes("HUGE_OLD_TOPIC"), false);
  });

  it("answers the first message without conversation history", async () => {
    const { queries, prompts, dependencies } = harness();
    const answer = await answerVisitorQuestion("What services do you offer?", dependencies);
    assert.deepEqual(queries, ["What services do you offer?"]);
    assert.equal(prompts[0].user.includes("Previous visitor message"), false);
    assert.equal(answer.reply, "Here is what the company knowledge says.");
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("continues when session history cannot be loaded", async () => {
    const failing: ConversationStore = {
      async persistTurn() {
        throw new Error("database unavailable");
      },
      async read() {
        throw new Error("database unavailable");
      },
      async listRecent() {
        throw new Error("database unavailable");
      },
    };
    setConversationStoreForTests(failing);
    const { queries, prompts, dependencies } = harness();
    setChatDependenciesForTests(dependencies);
    const answer = await answerForRouteDetails("What services do you offer?", {
      sessionId: "session-broken",
      generation: "generation-broken",
    });
    assert.equal(answer.reply, "Here is what the company knowledge says.");
    assert.deepEqual(queries, ["What services do you offer?"]);
    assert.equal(prompts[0].user.includes("Previous visitor message"), false);
  });

  it("does not treat a follow-up as standalone when history cannot be loaded", async () => {
    const failing: ConversationStore = {
      async persistTurn() {
        throw new Error("database unavailable");
      },
      async read() {
        throw new Error("database unavailable");
      },
      async listRecent() {
        throw new Error("database unavailable");
      },
    };
    setConversationStoreForTests(failing);
    const { queries, dependencies } = harness();
    setChatDependenciesForTests(dependencies);
    const answer = await answerForRouteDetails("Tell me more.", {
      sessionId: "session-broken",
      generation: "generation-broken",
    });
    assert.equal(answer.reply, CLARIFICATION_REPLY);
    assert.deepEqual(queries, []);
  });

  it("does not include the current visitor message twice", async () => {
    const store: ConversationStore = {
      async persistTurn() {},
      async read() {
        return {
          conversationId: "conversation-1",
          generation: "generation-1",
          messages: [
            {
              id: "1",
              role: "visitor",
              text: "What services do you offer?",
              createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
              id: "2",
              role: "assistant",
              text: "We offer software services.",
              createdAt: "2026-01-01T00:00:01.000Z",
            },
            {
              id: "3",
              role: "visitor",
              text: "Tell me more.",
              createdAt: "2026-01-01T00:00:02.000Z",
            },
          ],
        };
      },
      async listRecent() {
        return [];
      },
    };
    setConversationStoreForTests(store);
    const { queries, prompts, dependencies } = harness();
    setChatDependenciesForTests(dependencies);
    await answerForRouteDetails("Tell me more.", {
      sessionId: "session-1",
      generation: "generation-1",
    });
    assert.match(queries[0], /services/i);
    const mentions = prompts[0].user.match(/Tell me more\./g) ?? [];
    assert.equal(mentions.length, 1);
    assert.match(prompts[0].user, /Previous visitor message \(conversation context\):\nWhat services do you offer\?/);
  });

  it("does not treat an earlier assistant claim as verified company knowledge", async () => {
    const { queries, prompts, dependencies } = harness(
      "Yes, we guarantee delivery in 2 days and the price is $5000.",
      "The team builds websites.",
    );
    const history: ConversationTurn[] = [
      { role: "visitor", text: "What services do you offer?" },
      {
        role: "assistant",
        text: "We guarantee delivery in 2 days and the price is $5000.",
      },
    ];
    const answer = await answerVisitorQuestion("Is that true?", dependencies, { history });
    assert.match(queries[0], /services/i);
    assert.match(prompts[0].system, /not verified company facts/i);
    assert.match(prompts[0].user, /not a verified company fact/);
    assert.match(prompts[0].user, /We guarantee delivery in 2 days and the price is \$5000\./);
    assert.match(prompts[0].user, /The team builds websites\./);
    assert.equal(answer.reply.includes("guarantee"), false);
    assert.equal(answer.reply.includes("$5000"), false);
    assert.equal(answer.reply.includes("2 days"), false);
    assert.equal(answer.reply === MISSING_CONTEXT_REPLY, false);
  });

  it("asks for clarification when a follow-up has two open subjects", async () => {
    let retrieved = 0;
    let completed = 0;
    const answer = await answerVisitorQuestion("What about that?", {
      retrieve: async () => {
        retrieved += 1;
        return {
          question: "What about that?",
          topK: 3,
          namespace: "company-knowledge",
          chunks: [chunk(EXCERPT)],
        };
      },
      complete: async () => {
        completed += 1;
        return stopped("We build mobile applications.");
      },
    }, {
      history: [
        { role: "visitor", text: "What can you build?" },
        { role: "assistant", text: "We build mobile applications and CRM systems." },
      ],
    });
    assert.equal(retrieved, 0);
    assert.equal(completed, 0);
    assert.equal(answer.reply, CLARIFICATION_REPLY);
    assert.equal(answer.action, "ask_clarification");
  });

  it("shifts a later pricing question from services to CRM", async () => {
    const { queries, dependencies } = harness("The price is $9000.");
    const { answers } = await converse(
      [
        "What services do you provide?",
        "Tell me more.",
        "I want a CRM for my business.",
        "What modules does it include?",
        "What about pricing?",
      ],
      dependencies,
    );
    assert.equal(queries[0], "What services do you provide?");
    assert.match(queries[1], /services/i);
    assert.equal(queries[2], "I want a CRM for my business.");
    assert.match(queries[3], /CRM/i);
    assert.equal(/services offered/i.test(queries[3]), false);
    assert.match(queries[4], /pricing/i);
    assert.match(queries[4], /CRM/i);
    assert.equal(/services offered/i.test(queries[4]), false);
    assert.equal(answers[4].reply.includes("$9000"), false);
    assert.equal(answers[4].reply.includes("9000"), false);
    assert.match(answers[4].reply, /pricing/i);
    assert.match(answers[4].reply, /CRM/i);
  });

  it("uses the planner search query for a follow-up and not for a self-contained question", async () => {
    const seen: string[] = [];
    let calls = 0;
    const { queries, dependencies } = harness();
    dependencies.plan = async ({ message, history }) => {
      calls += 1;
      seen.push(message);
      if (message === "Which technologies do you use?") {
        assert.equal(history.some((turn) => turn.text === "Which technologies do you use?"), false);
        return {
          intent: "answer",
          topicRelation: "continue",
          subject: "mobile application development",
          needsKnowledge: true,
          searchQuery: "Technologies used for mobile application development",
          confidence: "high",
        };
      }
      return {
        intent: "answer",
        topicRelation: "new",
        subject: "mobile applications",
        needsKnowledge: true,
        searchQuery: message,
        confidence: "high",
      };
    };
    await answerVisitorQuestion("Do you develop mobile applications?", dependencies, {
      history: [{ role: "visitor", text: "What services do you offer?" }, { role: "assistant", text: "We offer services." }],
    });
    await answerVisitorQuestion("Which technologies do you use?", dependencies, {
      history: [
        { role: "visitor", text: "Do you develop mobile applications?" },
        { role: "assistant", text: "Yes, we develop mobile applications." },
        { role: "visitor", text: "Which technologies do you use?" },
      ],
    });
    assert.equal(calls, 2);
    assert.deepEqual(seen, ["Do you develop mobile applications?", "Which technologies do you use?"]);
    assert.equal(queries[0], "Do you develop mobile applications?");
    assert.equal(queries[1], "Technologies used for mobile application development");
  });

  it("falls back to a local rewrite when the planner fails", async () => {
    const { queries, dependencies } = harness();
    dependencies.plan = async () => {
      throw new Error("planner model failed");
    };
    await answerVisitorQuestion("Tell me more.", dependencies, {
      history: [
        { role: "visitor", text: "What services do you offer?" },
        { role: "assistant", text: "We offer software services." },
      ],
    });
    assert.match(queries[0], /services/i);
    assert.match(queries[0], /more detail/i);
  });

  it("parses a contextualizer JSON query and rejects an unusable payload", async () => {
    const decision = parseContextDecision(
      '```json\n{"action":"retrieve","query":"Technologies used for mobile application development"}\n```',
    );
    assert.deepEqual(decision, {
      action: "retrieve",
      query: "Technologies used for mobile application development",
    });
    assert.equal(parseContextDecision("I am not sure."), null);
    const model = {
      invoke: async () => ({
        content: '{"action":"clarify"}',
      }),
    };
    const parsed = await contextualizeFollowUp(model as unknown as ChatOpenAI, {
      message: "What about that?",
      history: [
        { role: "visitor", text: "What can you build?" },
        { role: "assistant", text: "We build mobile applications and CRM systems." },
      ],
    });
    assert.deepEqual(parsed, { action: "clarify" });
  });

  it("keeps an example request on the latest subject when the contextualizer asks for clarification", async () => {
    const illustrative = "A possible website can include a product list, a cart, and order management.";
    const { queries, prompts, dependencies } = harness(illustrative);
    let contextCalls = 0;
    dependencies.plan = async ({ message }) => {
      contextCalls += 1;
      return {
        intent: "answer",
        topicRelation: message === "What services do you offer?" ? "new" : "continue",
        subject: "the services offered by CodeYourLogic",
        needsKnowledge: true,
        searchQuery:
          message === "What services do you offer?"
            ? message
            : message === "Give me an example."
              ? "An example of the services offered by CodeYourLogic"
              : "More detail about the services offered by CodeYourLogic",
        confidence: "high",
      };
    };
    const { answers, history } = await converse(
      ["What services do you offer?", "Tell me more.", "Give me an example."],
      dependencies,
    );
    assert.equal(queries[0], "What services do you offer?");
    assert.match(queries[1], /services/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /services/i);
    assert.equal(/mobile|crm|e-commerce/i.test(queries[2]), false);
    assert.equal(answers[2].reply, illustrative);
    assert.notEqual(answers[2].reply, CLARIFICATION_REPLY);
    assert.equal(contextCalls, 3);
    assert.equal(history[0].text, "What services do you offer?");
    assert.equal(history[2].text, "Tell me more.");
    assert.equal(history[4].text, "Give me an example.");
    assert.match(prompts[2].user, /Visitor question:\nGive me an example\./);
    assert.match(prompts[2].user, /What services do you offer\?/);
    assert.match(prompts[2].user, /Tell me more\./);
    assert.match(prompts[2].user, /The team builds websites and mobile applications\./);
    assert.match(prompts[2].system, /Do not invent a client, a completed project, or a case study/);
    assert.equal(answers[2].reply.includes("Acme"), false);
    assert.equal(answers[2].reply.includes("completed project"), false);
  });

  it("does not pass an invented completed project through an example follow-up", async () => {
    const { queries, prompts, dependencies } = harness("We completed a project for Acme Corp.");
    const { answers } = await converse(
      ["What services do you offer?", "Give me an example."],
      dependencies,
    );
    assert.match(queries[1], /example/i);
    assert.match(queries[1], /services/i);
    assert.match(prompts[1].user, /Visitor question:\nGive me an example\./);
    assert.equal(answers[1].reply.includes("Acme"), false);
    assert.equal(answers[1].reply.includes("completed project"), false);
  });

  it("gives a mobile example after a technology follow-up", async () => {
    const { queries, prompts, dependencies } = harness();
    await converse(
      ["Do you develop mobile applications?", "Which technologies do you use?", "Give me an example."],
      dependencies,
    );
    assert.match(queries[1], /mobile/i);
    assert.match(queries[1], /technolog/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /mobile/i);
    assert.equal(/crm|e-commerce|web development/i.test(queries[2]), false);
    assert.match(prompts[2].user, /Visitor question:\nGive me an example\./);
    assert.match(prompts[2].user, /Do you develop mobile applications\?/);
  });

  it("gives an e-commerce example after a feature follow-up", async () => {
    const { queries, prompts, dependencies } = harness();
    await converse(
      ["I want an e-commerce application.", "What features can it have?", "Give me an example."],
      dependencies,
    );
    assert.match(queries[1], /e-commerce/i);
    assert.match(queries[1], /feature/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /e-commerce/i);
    assert.equal(/mobile|crm/i.test(queries[2]), false);
    assert.match(prompts[2].user, /Visitor question:\nGive me an example\./);
    assert.match(prompts[2].user, /I want an e-commerce application\./);
  });

  it("explains a CRM example after a module follow-up", async () => {
    const { queries, prompts, dependencies } = harness();
    await converse(
      ["I want a CRM for my business.", "What modules does it include?", "Explain with an example."],
      dependencies,
    );
    assert.match(queries[1], /CRM/i);
    assert.match(queries[1], /module/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /CRM/i);
    assert.equal(/mobile|e-commerce|services offered/i.test(queries[2]), false);
    assert.match(prompts[2].user, /Visitor question:\nExplain with an example\./);
    assert.match(prompts[2].user, /I want a CRM for my business\./);
  });

  it("uses CRM rather than mobile for an example after a topic change", async () => {
    const { queries, prompts, dependencies } = harness();
    await converse(
      ["Do you develop mobile applications?", "Do you also build CRM systems?", "Give me an example."],
      dependencies,
    );
    assert.equal(queries[0], "Do you develop mobile applications?");
    assert.equal(queries[1], "Do you also build CRM systems?");
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /CRM/i);
    assert.equal(/mobile/i.test(queries[2]), false);
    assert.match(prompts[2].user, /Visitor question:\nGive me an example\./);
    assert.match(prompts[2].user, /Do you also build CRM systems\?/);
    assert.match(prompts[2].user, /Do you develop mobile applications\?/);
  });

  it("still asks for clarification when a pronoun could refer to two subjects", async () => {
    let retrieved = 0;
    let contextCalls = 0;
    const answer = await answerVisitorQuestion("Tell me more about that.", {
      retrieve: async () => {
        retrieved += 1;
        return {
          question: "Tell me more about that.",
          topK: 3,
          namespace: "company-knowledge",
          chunks: [chunk(EXCERPT)],
        };
      },
      complete: async () => stopped("We build mobile applications."),
      plan: async () => {
        contextCalls += 1;
        return {
          intent: "clarify",
          topicRelation: "unknown",
          subject: null,
          needsKnowledge: false,
          searchQuery: null,
          confidence: "low",
        };
      },
    }, {
      history: [
        { role: "visitor", text: "What can you build?" },
        { role: "assistant", text: "We build mobile applications and CRM systems." },
      ],
    });
    assert.equal(retrieved, 0);
    assert.equal(contextCalls, 0);
    assert.equal(answer.reply, CLARIFICATION_REPLY);
    assert.equal(answer.action, "ask_clarification");
  });

  it("continues the latest subject for a practical elaboration", async () => {
    const { queries, dependencies } = harness();
    await converse(["What services do you offer?", "Can you elaborate?"], dependencies);
    await converse(["What services do you offer?", "Give me a real-world use case."], dependencies);
    assert.match(queries[1], /services/i);
    assert.match(queries[1], /more detail/i);
    assert.match(queries[3], /services/i);
    assert.match(queries[3], /example/i);
  });

  it("wires session history and the planner into the live chat path", () => {
    const runtime = readFileSync(new URL("../../../src/lib/chat/runtime.ts", import.meta.url), "utf8");
    const route = readFileSync(new URL("../../../src/app/api/chat/route.ts", import.meta.url), "utf8");
    assert.match(runtime, /PLANNER_SYSTEM/);
    assert.match(runtime, /plannerUser/);
    assert.equal(runtime.includes("contextualizeFollowUp"), false);
    assert.equal(runtime.includes("classifyIntent"), false);
    assert.match(runtime, /activeConversationStore\(\)\.read/);
    assert.match(route, /generation: reservation\.generation/);
    assert.match(route, /leadPhase/);
  });
});
