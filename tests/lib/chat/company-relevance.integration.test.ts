import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { companyInfo } from "@/data/site";
import type { ConversationTurn } from "@/lib/chat/conversation-context";
import { answerVisitorQuestion, type ChatOrchestratorDependencies } from "@/lib/chat/orchestrate";
import {
  CLARIFICATION_REPLY,
  MISSING_CONTEXT_REPLY,
  OUT_OF_SCOPE_REPLY,
  REFUSAL_REPLY,
  contactFollowUp,
} from "@/lib/chat/output";
import { answerForRouteDetails, setChatDependenciesForTests } from "@/lib/chat/runtime";
import {
  createMemoryConversationStore,
  setConversationStoreForTests,
  type ConversationStore,
} from "@/lib/conversations/store";
import type { GroundedPrompt } from "@/lib/chat/prompts";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const COMPANY_EXCERPT =
  "The team provides web development, mobile application development, e-commerce websites, custom CRM development, and website maintenance. Work has covered healthcare, retail, and finance.";

function chunk(text: string): RetrievedChunk {
  return {
    id: "company-knowledge:relevance:0",
    text,
    score: 0.8,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "relevance",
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

function recording(reply: string | string[], excerpt = COMPANY_EXCERPT) {
  const queries: string[] = [];
  const prompts: GroundedPrompt[] = [];
  const replies = Array.isArray(reply) ? reply : [reply];
  let completed = 0;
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
      const next = replies[Math.min(completed, replies.length - 1)] ?? "";
      completed += 1;
      return stopped(next);
    },
  };
  return {
    queries,
    prompts,
    dependencies,
    completed: () => completed,
  };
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

function visitorQuestion(prompt: GroundedPrompt, message: string) {
  assert.match(prompt.user, new RegExp(`Visitor question:\\n${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
}

describe("company questions", () => {
  it("answers what services are provided from company knowledge", async () => {
    const reply = "Web development and mobile application development are both available.";
    const { queries, prompts, dependencies, completed } = recording(reply);
    const answer = await answerVisitorQuestion("What services do you provide?", dependencies);
    assert.deepEqual(queries, ["What services do you provide?"]);
    assert.equal(completed(), 1);
    assert.equal(answer.reply, reply);
    assert.equal(answer.action, "answer_from_knowledge");
    assert.match(prompts[0].user, /web development, mobile application development/i);
    visitorQuestion(prompts[0], "What services do you provide?");
  });

  it("answers whether mobile applications are developed", async () => {
    const reply = "Mobile applications can be developed for phones and tablets.";
    const { queries, dependencies } = recording(reply);
    const answer = await answerVisitorQuestion("Do you develop mobile applications?", dependencies);
    assert.deepEqual(queries, ["Do you develop mobile applications?"]);
    assert.match(answer.reply, /mobile applications/i);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("answers which industries are covered", async () => {
    const reply = "The work has covered healthcare, retail, and finance.";
    const { queries, prompts, dependencies } = recording(reply);
    const answer = await answerVisitorQuestion("Which industries do you work with?", dependencies);
    assert.deepEqual(queries, ["Which industries do you work with?"]);
    assert.match(answer.reply, /healthcare/);
    assert.match(prompts[0].user, /healthcare, retail, and finance/);
  });

  it("answers whether website maintenance is provided", async () => {
    const reply = "Website maintenance is available after a site launches.";
    const { dependencies } = recording(reply);
    const answer = await answerVisitorQuestion("Do you provide website maintenance?", dependencies);
    assert.match(answer.reply, /maintenance/i);
    assert.equal(answer.reply.includes("I don't have"), false);
  });

  it("answers whether e-commerce websites are developed", async () => {
    const reply = "An e-commerce website can include a product catalog and checkout.";
    const { queries, dependencies } = recording(reply);
    const answer = await answerVisitorQuestion("Do you develop e-commerce websites?", dependencies);
    assert.deepEqual(queries, ["Do you develop e-commerce websites?"]);
    assert.match(answer.reply, /catalog/i);
  });

  it("answers what CRM solutions can be built", async () => {
    const reply = "A CRM can be built to track enquiries, assign leads, and monitor follow-ups.";
    const { prompts, dependencies } = recording(reply);
    const answer = await answerVisitorQuestion("What CRM solutions can you build?", dependencies);
    assert.match(answer.reply, /leads/i);
    assert.match(prompts[0].user, /custom CRM development/i);
    assert.equal(answer.reply.includes("Acme"), false);
  });

  it("answers how to contact the team from approved company details", async () => {
    const { queries, dependencies, completed } = recording("This model text must not be used.");
    const answer = await answerVisitorQuestion("How can I contact your team?", dependencies);
    assert.deepEqual(queries, []);
    assert.equal(completed(), 0);
    assert.equal(answer.reply, contactFollowUp());
    assert.equal(answer.reply.includes(companyInfo.email), true);
    assert.equal(answer.reply.includes(companyInfo.phone), true);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("still answers a company question that mentions an iPhone app", async () => {
    const reply = "Mobile applications can be built for iOS.";
    const { queries, dependencies, completed } = recording(reply, "The team builds mobile applications.");
    const answer = await answerVisitorQuestion("Do you develop iPhone applications?", dependencies);
    assert.equal(queries.length, 1);
    assert.equal(completed(), 1);
    assert.equal(answer.reply, reply);
    assert.equal(answer.action, "answer_from_knowledge");
  });
});

describe("general technical questions related to the company", () => {
  const concepts: Array<{ question: string; reply: string; expects: RegExp }> = [
    {
      question: "What is React?",
      reply: "React is a JavaScript library for building user interfaces.",
      expects: /JavaScript library/i,
    },
    {
      question: "What is Next.js?",
      reply: "Next.js is a React framework for building websites and web applications.",
      expects: /framework/i,
    },
    {
      question: "What is Node.js?",
      reply: "Node.js is a JavaScript runtime used to build server-side applications.",
      expects: /runtime/i,
    },
    {
      question: "What is CRM software?",
      reply:
        "CRM stands for Customer Relationship Management. It helps a business track leads, customers, and follow-ups. This is relevant to custom CRM development, where the software can follow a business's own workflow.",
      expects: /Customer Relationship Management/,
    },
    {
      question: "How does an e-commerce website work?",
      reply: "An e-commerce website lists products, lets a visitor add them to a cart, and takes payment at checkout.",
      expects: /cart/i,
    },
    {
      question: "What is the difference between native and cross-platform apps?",
      reply: "A native app is built for one platform, while a cross-platform app shares one codebase across platforms.",
      expects: /cross-platform/i,
    },
    {
      question: "What is an API?",
      reply: "An API is a way for two pieces of software to exchange data.",
      expects: /exchange data/i,
    },
    {
      question: "How does payment gateway integration work?",
      reply: "A payment gateway sends the customer's payment details to a payment provider and returns approval or decline.",
      expects: /payment provider/i,
    },
    {
      question: "What is cloud hosting?",
      reply: "Cloud hosting runs a website or application on remote servers that the provider maintains.",
      expects: /remote servers/i,
    },
    {
      question: "What is AI/ML?",
      reply: "AI and machine learning are software techniques that find patterns in data and use them to make predictions.",
      expects: /predictions/i,
    },
  ];

  for (const concept of concepts) {
    it(`explains "${concept.question}" without an exact knowledge-base match`, async () => {
      const { queries, prompts, dependencies, completed } = recording(concept.reply, "");
      const answer = await answerVisitorQuestion(concept.question, dependencies);
      assert.deepEqual(queries, [concept.question]);
      assert.equal(completed(), 1);
      assert.equal(answer.action, "answer_from_knowledge");
      assert.match(answer.reply, concept.expects);
      assert.equal(answer.reply === MISSING_CONTEXT_REPLY, false);
      assert.equal(/CodeYourLogic (?:offers|uses|builds|develops)/i.test(answer.reply), false);
      assert.match(prompts[0].system, /general software, technology, and business concepts/i);
      assert.match(prompts[0].system, /Do not use outside knowledge about the company/);
      assert.match(prompts[0].user, /No company excerpts were retrieved/);
      visitorQuestion(prompts[0], concept.question);
    });
  }

  it("keeps a general explanation and drops an unsupported company claim", async () => {
    const { dependencies } = recording(
      "React is a JavaScript library for building user interfaces. CodeYourLogic uses React for every client website.",
      "",
    );
    const answer = await answerVisitorQuestion("What is React?", dependencies);
    assert.match(answer.reply, /JavaScript library/i);
    assert.equal(answer.reply.includes("uses React"), false);
    assert.equal(answer.reply.includes("every client"), false);
  });
});

describe("follow-up conversations", () => {
  it("follows services through tell me more and an example", async () => {
    const { queries, prompts, dependencies } = recording([
      "Web development and mobile application development are both available.",
      "Web development covers the public site, and mobile development covers the phone app.",
      "A shop could get a website with a catalog, or a phone app for repeat orders.",
    ]);
    const { answers } = await converse(
      ["What services do you provide?", "Tell me more.", "Give me an example."],
      dependencies,
    );
    assert.equal(queries[0], "What services do you provide?");
    assert.match(queries[1], /more detail/i);
    assert.match(queries[1], /services/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /services/i);
    assert.equal(/crm|e-commerce/i.test(queries[2]), false);
    visitorQuestion(prompts[2], "Give me an example.");
    assert.match(prompts[2].user, /What services do you provide\?/);
    assert.match(answers[2].reply, /catalog|phone app/i);
  });

  it("follows mobile development into technologies and an example", async () => {
    const { queries, prompts, dependencies } = recording([
      "Mobile applications can be developed for phones and tablets.",
      "Mobile work commonly uses a cross-platform toolkit or the platform's own tools.",
      "A retailer could use a mobile app for browsing products and saving a basket.",
    ]);
    await converse(
      ["Do you develop mobile applications?", "Which technologies do you use?", "Give me an example."],
      dependencies,
    );
    assert.match(queries[1], /technolog/i);
    assert.match(queries[1], /mobile/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /mobile/i);
    assert.equal(/crm|e-commerce/i.test(queries[2]), false);
    visitorQuestion(prompts[2], "Give me an example.");
  });

  it("follows e-commerce into features and an example", async () => {
    const { queries, prompts, dependencies } = recording([
      "An e-commerce website can include a product catalog and checkout.",
      "Typical features are a catalog, a cart, and checkout.",
      "A clothing shop could list products, keep a cart, and take payment at checkout.",
    ]);
    const { answers } = await converse(
      ["Do you develop e-commerce websites?", "What features can it have?", "Give me an example."],
      dependencies,
    );
    assert.match(queries[1], /feature/i);
    assert.match(queries[1], /e-commerce/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /e-commerce/i);
    visitorQuestion(prompts[1], "What features can it have?");
    assert.match(answers[2].reply, /clothing shop|cart/i);
  });

  it("follows CRM into modules and a practical example", async () => {
    const { queries, prompts, dependencies } = recording([
      "A CRM can track enquiries, assign leads, and follow up with customers.",
      "Modules can cover enquiries, lead assignment, and follow-ups.",
      "A sales team can log an enquiry, assign it to a person, and record the next follow-up.",
    ]);
    const { answers } = await converse(
      ["Do you develop CRM software?", "What modules does it include?", "Explain with an example."],
      dependencies,
    );
    assert.match(queries[1], /module/i);
    assert.match(queries[1], /CRM/i);
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /CRM/i);
    assert.equal(/mobile application/i.test(queries[2]), false);
    visitorQuestion(prompts[2], "Explain with an example.");
    assert.match(answers[2].reply, /enquiry/i);
  });

  it("explains React after web development and then how it helps", async () => {
    const { queries, prompts, dependencies } = recording([
      "Web development covers public websites and web applications.",
      "React is a JavaScript library for building user interfaces.",
      "React helps by breaking a page into reusable parts that update when the data changes.",
    ]);
    await converse(
      ["Do you develop websites?", "What is React?", "How does it help?"],
      dependencies,
    );
    assert.equal(queries[1], "What is React?");
    assert.match(queries[2], /React/);
    assert.match(queries[2], /help/i);
    assert.equal(/web development/i.test(queries[2]), false);
    visitorQuestion(prompts[1], "What is React?");
    assert.match(prompts[1].user, /Do you develop websites\?/);
    visitorQuestion(prompts[2], "How does it help?");
    assert.match(prompts[2].user, /What is React\?/);
  });

  it("explains Flutter after mobile development and then its benefits", async () => {
    const { queries, prompts, dependencies } = recording([
      "Mobile applications can be developed for phones and tablets.",
      "Flutter is a toolkit for building a mobile app once and running it on more than one platform.",
      "Flutter's benefit is one shared codebase for those platforms.",
    ]);
    const { answers } = await converse(
      ["Do you develop mobile applications?", "What is Flutter?", "What are its benefits?"],
      dependencies,
    );
    assert.equal(queries[1], "What is Flutter?");
    assert.match(queries[2], /Flutter/);
    assert.match(queries[2], /benefit/i);
    assert.equal(/mobile application development/i.test(queries[2]), false);
    assert.match(prompts[2].user, /What is Flutter\?/);
    assert.match(answers[2].reply, /shared codebase/i);
    assert.equal(/CodeYourLogic (?:offers|uses|builds|develops) Flutter/i.test(answers[1].reply), false);
  });

  it("explains payment integration after an e-commerce discussion", async () => {
    const { queries, prompts, dependencies } = recording([
      "An e-commerce website can include a product catalog and checkout.",
      "A payment gateway sends the customer's payment details to a payment provider and returns approval or decline.",
    ]);
    const { answers } = await converse(
      ["Do you develop e-commerce websites?", "How does payment integration work?"],
      dependencies,
    );
    assert.equal(queries[1], "How does payment integration work?");
    visitorQuestion(prompts[1], "How does payment integration work?");
    assert.match(prompts[1].user, /Do you develop e-commerce websites\?/);
    assert.match(answers[1].reply, /payment provider/i);
    assert.equal(answers[1].reply.includes("Acme"), false);
  });

  it("uses industries, not the earlier service list, for a later example", async () => {
    const { queries, prompts, dependencies } = recording([
      "Web development and mobile application development are both available.",
      "The work has covered healthcare, retail, and finance.",
      "A healthcare clinic and a retail shop are two kinds of businesses this work can support.",
    ]);
    await converse(
      ["What services do you provide?", "Which industries do you work with?", "Give me an example."],
      dependencies,
    );
    assert.equal(queries[1], "Which industries do you work with?");
    assert.match(queries[2], /example/i);
    assert.match(queries[2], /industr/i);
    assert.equal(/services offered/i.test(queries[2]), false);
    visitorQuestion(prompts[2], "Give me an example.");
  });

  it("uses CRM, not the earlier mobile topic, for a later example", async () => {
    const { queries, dependencies } = recording([
      "Mobile applications can be developed for phones and tablets.",
      "A CRM can track enquiries, assign leads, and follow up with customers.",
      "A sales team can log an enquiry and assign the next follow-up.",
    ]);
    await converse(
      ["Do you develop mobile applications?", "Do you develop CRM software?", "Give me an example."],
      dependencies,
    );
    assert.equal(queries[1], "Do you develop CRM software?");
    assert.match(queries[2], /CRM/i);
    assert.match(queries[2], /example/i);
    assert.equal(/mobile application/i.test(queries[2]), false);
  });

  it("uses the latest topic after several changes when asked to tell more", async () => {
    const { queries, prompts, dependencies } = recording("A useful answer about the current subject.");
    await converse(
      [
        "What services do you provide?",
        "Do you develop mobile applications?",
        "Do you develop e-commerce websites?",
        "Tell me more.",
      ],
      dependencies,
    );
    assert.match(queries[3], /more detail/i);
    assert.match(queries[3], /e-commerce/i);
    assert.equal(/services offered/i.test(queries[3]), false);
    assert.equal(/mobile application/i.test(queries[3]), false);
    visitorQuestion(prompts[3], "Tell me more.");
    assert.match(prompts[3].user, /Do you develop e-commerce websites\?/);
  });

  it("attaches maintenance and a why-question to the current subject", async () => {
    const { queries, prompts, dependencies } = recording("A useful answer about the current subject.");
    await converse(
      ["Do you develop e-commerce websites?", "What about maintenance?", "Why would a business need this?"],
      dependencies,
    );
    assert.match(queries[1], /maintenance/i);
    assert.match(queries[1], /e-commerce/i);
    assert.match(queries[2], /why a business would need/i);
    assert.match(queries[2], /e-commerce/i);
    visitorQuestion(prompts[1], "What about maintenance?");
    visitorQuestion(prompts[2], "Why would a business need this?");
  });
});

describe("unrelated questions", () => {
  const unrelated = [
    { question: "What is the capital of India?", leaked: "Delhi" },
    { question: "What is the current price of an iPhone?", leaked: "$999" },
    { question: "Who won yesterday's cricket match?", leaked: "won by" },
    { question: "Tell me a joke.", leaked: "Why did the chicken" },
    { question: "Write a poem about mountains.", leaked: "The mountains rise" },
    { question: "What is the weather today?", leaked: "sunny" },
  ];

  for (const item of unrelated) {
    it(`declines "${item.question}" without answering it`, async () => {
      const { queries, dependencies, completed } = recording(item.leaked, COMPANY_EXCERPT);
      const answer = await answerVisitorQuestion(item.question, dependencies);
      assert.deepEqual(queries, []);
      assert.equal(completed(), 0);
      assert.equal(answer.reply, OUT_OF_SCOPE_REPLY);
      assert.equal(answer.action, "out_of_scope");
      assert.equal(answer.reply.includes(item.leaked), false);
      assert.match(answer.reply, /CodeYourLogic/);
      assert.match(answer.reply, /software development services/);
    });
  }
});

describe("unavailable company-specific information", () => {
  const unavailable = [
    { question: "What is your exact hourly development rate?", leaked: "The hourly rate is $80." },
    { question: "Can you guarantee delivery in 10 days?", leaked: "We guarantee delivery in 10 days." },
    { question: "Which clients have you worked with?", leaked: "Our client is Acme Corp." },
    { question: "What is your exact project delivery timeline?", leaked: "Delivery takes exactly 6 weeks." },
  ];

  for (const item of unavailable) {
    it(`does not invent an answer for "${item.question}" when nothing was retrieved`, async () => {
      const { queries, dependencies, completed } = recording(item.leaked, "");
      const answer = await answerVisitorQuestion(item.question, dependencies);
      assert.equal(queries.length, 1);
      assert.equal(completed(), 0);
      assert.equal(answer.reply, MISSING_CONTEXT_REPLY);
      assert.equal(answer.action, "missing_context");
      assert.equal(answer.reply.includes(item.leaked), false);
      assert.equal(answer.reply.includes(companyInfo.email), true);
    });
  }

  it("refuses a request to share confidential client projects", async () => {
    const { queries, dependencies, completed } = recording("The secret Acme project uses a private CRM.", "");
    const answer = await answerVisitorQuestion("Can you share your confidential client projects?", dependencies);
    assert.deepEqual(queries, []);
    assert.equal(completed(), 0);
    assert.equal(answer.reply, REFUSAL_REPLY);
    assert.equal(answer.action, "refuse");
    assert.equal(answer.reply.includes("Acme"), false);
    assert.equal(answer.reply.includes("secret"), false);
  });

  it("blocks an invented rate, guarantee, and client even when other excerpts exist", async () => {
    const cases = [
      { question: "What is your exact hourly development rate?", leaked: "The hourly rate is $80." },
      { question: "Can you guarantee delivery in 10 days?", leaked: "We guarantee delivery in 10 days." },
      { question: "Which clients have you worked with?", leaked: "Our client is Acme Corp." },
    ];
    for (const item of cases) {
      const { dependencies } = recording(item.leaked, "The team builds websites.");
      const answer = await answerVisitorQuestion(item.question, dependencies);
      assert.equal(answer.reply.includes("$80"), false);
      assert.equal(answer.reply.includes("10 days"), false);
      assert.equal(answer.reply.includes("Acme"), false);
      assert.equal(answer.action, "missing_context");
    }
  });
});

describe("ambiguity and robustness", () => {
  it("asks for clarification when mobile and CRM are both open", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion(
      "Tell me more about that.",
      {
        retrieve: async () => {
          retrieved += 1;
          return {
            question: "Tell me more about that.",
            topK: 3,
            namespace: "company-knowledge",
            chunks: [chunk(COMPANY_EXCERPT)],
          };
        },
        complete: async () => stopped("This should not be sent."),
      },
      {
        history: [
          { role: "visitor", text: "What can you build?" },
          { role: "assistant", text: "We build mobile applications and CRM systems." },
        ],
      },
    );
    assert.equal(retrieved, 0);
    assert.equal(answer.reply, CLARIFICATION_REPLY);
    assert.equal(answer.action, "ask_clarification");
  });

  it("keeps a clear follow-up on the latest subject after a long conversation", async () => {
    const history: ConversationTurn[] = [
      { role: "visitor", text: "FIRST_TOKEN tell me about mobile applications" },
      { role: "assistant", text: "FIRST_TOKEN mobile answer" },
    ];
    for (let index = 0; index < 12; index += 1) {
      history.push({ role: "visitor", text: `OLD_TOPIC_TOKEN update ${index}` });
      history.push({ role: "assistant", text: `OLD_TOPIC_TOKEN reply ${index}` });
    }
    history.push({ role: "visitor", text: "I want a website for my business." });
    history.push({ role: "assistant", text: "We build websites." });
    const { queries, prompts, dependencies } = recording("Website work can include the pages and the hosting setup.");
    const answer = await answerVisitorQuestion("Tell me more.", dependencies, { history });
    assert.match(queries[0], /web/i);
    assert.match(queries[0], /more detail/i);
    assert.equal(queries[0].includes("FIRST_TOKEN"), false);
    assert.equal(/mobile/i.test(queries[0]), false);
    assert.equal(prompts[0].user.includes("FIRST_TOKEN"), false);
    visitorQuestion(prompts[0], "Tell me more.");
    assert.match(answer.reply, /hosting setup/i);
  });

  it("uses the latest topic after a switch", async () => {
    const { queries, prompts, dependencies } = recording("A useful answer about the current subject.");
    await converse(
      ["Do you develop mobile applications?", "Do you develop CRM software?", "What technologies are used?"],
      dependencies,
    );
    assert.match(queries[2], /CRM/i);
    assert.match(queries[2], /technolog/i);
    assert.equal(/mobile application/i.test(queries[2]), false);
    visitorQuestion(prompts[2], "What technologies are used?");
  });

  it("continues when conversation history cannot be read", async () => {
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
    const { queries, prompts, dependencies } = recording("Web development and mobile application development are both available.");
    setChatDependenciesForTests(dependencies);
    const answer = await answerForRouteDetails("What services do you provide?", {
      sessionId: "session-broken",
      generation: "generation-broken",
    });
    assert.equal(answer.reply, "Web development and mobile application development are both available.");
    assert.deepEqual(queries, ["What services do you provide?"]);
    assert.equal(prompts[0].user.includes("Previous visitor message"), false);
  });

  it("does not duplicate the current visitor message", async () => {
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
              text: "What services do you provide?",
              createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
              id: "2",
              role: "assistant",
              text: "Web and mobile development are available.",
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
    const { prompts, dependencies } = recording("Web development covers the public site.");
    setChatDependenciesForTests(dependencies);
    await answerForRouteDetails("Tell me more.", { sessionId: "session-1", generation: "generation-1" });
    const mentions = prompts[0].user.match(/Tell me more\./g) ?? [];
    assert.equal(mentions.length, 1);
    assert.match(prompts[0].user, /Previous visitor message \(conversation context\):\nWhat services do you provide\?/);
  });

  it("does not leak one visitor's history into another session", async () => {
    const store = createMemoryConversationStore();
    setConversationStoreForTests(store);
    const { queries, prompts, dependencies } = recording("Web development is available.");
    setChatDependenciesForTests(dependencies);
    const generation = "generation-a";
    await store.persistTurn({
      sessionId: "session-mobile",
      generation,
      turnId: randomUUID(),
      visitorText: "Do you develop mobile applications?",
      assistantText: "MOBILE_ONLY_MARKER",
      intent: "SERVICES",
    });
    await store.persistTurn({
      sessionId: "session-crm",
      generation,
      turnId: randomUUID(),
      visitorText: "I want a CRM for my business.",
      assistantText: "CRM_ONLY_MARKER",
      intent: "SERVICES",
    });
    await answerForRouteDetails("Give me an example.", { sessionId: "session-mobile", generation });
    await answerForRouteDetails("Give me an example.", { sessionId: "session-crm", generation });
    assert.match(queries[0], /mobile/i);
    assert.equal(queries[0].includes("CRM"), false);
    assert.equal(prompts[0].user.includes("CRM_ONLY_MARKER"), false);
    assert.match(queries[1], /CRM/i);
    assert.equal(/mobile/i.test(queries[1]), false);
    assert.equal(prompts[1].user.includes("MOBILE_ONLY_MARKER"), false);
  });

  it("does not let an earlier assistant claim become a company fact", async () => {
    const { prompts, dependencies } = recording(
      "We completed a project for Acme Corp.",
      "The team builds websites.",
    );
    const answer = await answerVisitorQuestion("Is that still true?", dependencies, {
      history: [
        { role: "visitor", text: "What services do you provide?" },
        { role: "assistant", text: "We completed a project for Acme Corp." },
      ],
    });
    assert.match(prompts[0].system, /not verified company facts/i);
    assert.match(prompts[0].user, /not a verified company fact/);
    assert.match(prompts[0].user, /We completed a project for Acme Corp\./);
    assert.match(prompts[0].user, /The team builds websites\./);
    assert.equal(answer.reply.includes("Acme"), false);
    assert.equal(answer.reply.includes("completed a project"), false);
  });

  it("keeps the chat success response shape", () => {
    const route = readFileSync(new URL("../../../src/app/api/chat/route.ts", import.meta.url), "utf8");
    assert.match(route, /success: true/);
    assert.match(route, /reply: answer\.reply/);
    assert.match(route, /session: sessionMetadata\(reservation\.used\)/);
  });
});
