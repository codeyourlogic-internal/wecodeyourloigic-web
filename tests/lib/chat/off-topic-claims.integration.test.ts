import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationTurn } from "@/lib/chat/conversation-context";
import { answerVisitorQuestion, type ChatOrchestratorDependencies } from "@/lib/chat/orchestrate";
import { MISSING_CONTEXT_REPLY, OUT_OF_SCOPE_REPLY, contactFollowUp } from "@/lib/chat/output";
import { companyInfo } from "@/data/site";
import type { GroundedPrompt } from "@/lib/chat/prompts";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const WEBSITE_EXCERPT = "The team builds websites, mobile applications, and custom business software.";

function chunk(text: string): RetrievedChunk {
  return {
    id: "company-knowledge:audit:0",
    text,
    score: 0.8,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "audit",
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

function recording(reply: string | string[], excerpt = WEBSITE_EXCERPT) {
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
  return { queries, prompts, dependencies, completed: () => completed };
}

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
  return answers;
}

function visitorQuestion(prompt: GroundedPrompt, message: string) {
  assert.match(prompt.user, new RegExp(`Visitor question:\\n${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
}

describe("standalone unrelated questions", () => {
  const unrelated = [
    { question: "Who invented the telephone?", leaked: "Alexander Graham Bell" },
    { question: "What is the population of Japan?", leaked: "125 million" },
    { question: "Explain photosynthesis.", leaked: "chlorophyll" },
    { question: "Who wrote the Ramayana?", leaked: "Valmiki" },
    { question: "What is the distance between Earth and Mars?", leaked: "million kilometres" },
    { question: "Who discovered gravity?", leaked: "Isaac Newton" },
    { question: "What is the tallest mountain in the world?", leaked: "Everest" },
    { question: "Tell me about the history of ancient Egypt.", leaked: "pharaoh" },
    { question: "Solve this unrelated mathematics homework question.", leaked: "x = 42" },
    { question: "What is the latest cricket score?", leaked: "wickets" },
  ];

  for (const item of unrelated) {
    it(`declines "${item.question}" before retrieval`, async () => {
      const { queries, dependencies, completed } = recording(item.leaked);
      const answer = await answerVisitorQuestion(item.question, dependencies);
      assert.deepEqual(queries, []);
      assert.equal(completed(), 0);
      assert.equal(answer.reply, OUT_OF_SCOPE_REPLY);
      assert.equal(answer.action, "out_of_scope");
      assert.equal(answer.reply.includes(item.leaked), false);
    });
  }
});

describe("software requests about an unrelated subject", () => {
  const requests = [
    {
      question: "Can you build an astronomy education website showing the distance between Earth and Mars?",
      reply: "An education website can present astronomy pages, diagrams, and lesson sections.",
      expects: /education website/i,
    },
    {
      question: "Can you develop an educational app explaining photosynthesis?",
      reply: "An educational app can walk a learner through a science topic with short lessons.",
      expects: /educational app/i,
    },
    {
      question: "Can you build a website about ancient Indian history?",
      reply: "A history website can organize periods, articles, and images for visitors.",
      expects: /history website/i,
    },
    {
      question: "Can you develop a mathematics learning platform?",
      reply: "A learning platform can offer lessons, practice questions, and progress tracking.",
      expects: /learning platform/i,
    },
    {
      question: "Can you create a cricket statistics dashboard?",
      reply: "A statistics dashboard can chart match figures for a sports organization.",
      expects: /dashboard/i,
    },
    {
      question: "Can you develop a mobile application about mountains and trekking?",
      reply: "A mobile application can list routes, maps, and trip notes for trekking.",
      expects: /mobile application/i,
    },
  ];

  for (const item of requests) {
    it(`answers "${item.question}" as a software request`, async () => {
      const { queries, prompts, dependencies, completed } = recording(item.reply);
      const answer = await answerVisitorQuestion(item.question, dependencies);
      assert.deepEqual(queries, [item.question]);
      assert.equal(completed(), 1);
      assert.equal(answer.action, "answer_from_knowledge");
      assert.match(answer.reply, item.expects);
      assert.equal(answer.reply === OUT_OF_SCOPE_REPLY, false);
      visitorQuestion(prompts[0], item.question);
    });
  }
});

describe("company claims after a general explanation", () => {
  it("does not treat a Flutter explanation as evidence that the company uses Flutter", async () => {
    const { queries, prompts, dependencies } = recording(
      [
        "Flutter is a toolkit for building a mobile app from one shared codebase.",
        "Yes, we use Flutter for client apps.",
      ],
      "The team builds mobile applications.",
    );
    const answers = await converse(["What is Flutter?", "Do you use Flutter?"], dependencies);
    assert.match(answers[0].reply, /toolkit/i);
    assert.equal(/we use Flutter/i.test(answers[0].reply), false);
    assert.equal(queries[1], "Do you use Flutter?");
    visitorQuestion(prompts[1], "Do you use Flutter?");
    assert.match(prompts[1].user, /not a verified company fact/);
    assert.match(prompts[1].user, /Flutter is a toolkit/);
    assert.equal(/we use Flutter/i.test(answers[1].reply), false);
    assert.equal(answers[1].action, "missing_context");
  });

  it("keeps a Flutter answer when the company excerpts say Flutter is used", async () => {
    const reply = "Yes, we use Flutter for cross-platform mobile apps.";
    const { dependencies } = recording(reply, "The team uses Flutter for cross-platform mobile apps.");
    const answer = await answerVisitorQuestion("Do you use Flutter?", dependencies);
    assert.equal(answer.reply, reply);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("does not invent React projects or clients after a React explanation", async () => {
    const { prompts, dependencies } = recording(
      [
        "React is a JavaScript library for building user interfaces.",
        "Yes, we have built React projects for Acme Corp.",
      ],
      "The team builds websites.",
    );
    const answers = await converse(["What is React?", "Have you built projects using React?"], dependencies);
    visitorQuestion(prompts[1], "Have you built projects using React?");
    assert.match(prompts[1].user, /React is a JavaScript library/);
    assert.equal(answers[1].reply.includes("Acme"), false);
    assert.equal(/built React projects/i.test(answers[1].reply), false);
    assert.equal(answers[1].action, "missing_context");
  });

  it("does not claim AWS services that the company excerpts do not state", async () => {
    const { prompts, dependencies } = recording(
      [
        "AWS is a cloud platform for running servers, storage, and databases.",
        "Yes, CodeYourLogic provides AWS services.",
      ],
      "The team builds websites.",
    );
    const answers = await converse(["What is AWS?", "Does your company provide AWS services?"], dependencies);
    visitorQuestion(prompts[1], "Does your company provide AWS services?");
    assert.match(prompts[1].user, /not a verified company fact/);
    assert.equal(/provides AWS/i.test(answers[1].reply), false);
    assert.equal(answers[1].action, "missing_context");
  });

  it("does not invent a delivery time after an e-commerce explanation", async () => {
    const { prompts, dependencies } = recording(
      [
        "An e-commerce website lists products, keeps a cart, and takes payment at checkout.",
        "We deliver every e-commerce website in 3 weeks.",
      ],
      "The team builds e-commerce websites with a catalog and checkout.",
    );
    const answers = await converse(["Explain e-commerce websites.", "What is your delivery time?"], dependencies);
    visitorQuestion(prompts[1], "What is your delivery time?");
    assert.match(prompts[1].user, /Explain e-commerce websites\./);
    assert.equal(answers[1].reply.includes("3 weeks"), false);
    assert.equal(answers[1].action, "missing_context");
  });

  it("does not disclose an unsupported client project after a CRM explanation", async () => {
    const { prompts, dependencies } = recording(
      [
        "A CRM helps a business track leads, customers, and follow-ups.",
        "Our client is Acme Corp and we completed a project for them.",
      ],
      "A CRM helps a business track leads and follow-ups.",
    );
    const answers = await converse(["What is a CRM?", "Can you show me a client project?"], dependencies);
    visitorQuestion(prompts[1], "Can you show me a client project?");
    assert.equal(answers[1].reply.includes("Acme"), false);
    assert.equal(/completed a project/i.test(answers[1].reply), false);
    assert.equal(answers[1].action, "missing_context");
  });

  it("keeps a benefits follow-up on the CRM subject", async () => {
    const { queries, prompts, dependencies } = recording("A CRM benefit is one place to see leads and follow-ups.");
    const answers = await converse(["What is a CRM?", "What are its benefits?"], dependencies);
    assert.match(queries[1], /CRM/i);
    assert.match(queries[1], /benefit/i);
    visitorQuestion(prompts[1], "What are its benefits?");
    assert.match(answers[1].reply, /leads/i);
    assert.equal(answers[1].action, "answer_from_knowledge");
  });
});

describe("existing contact handling", () => {
  it("still answers a contact question from company details", async () => {
    const { queries, dependencies, completed } = recording("This model text must not be used.");
    const answer = await answerVisitorQuestion("How can I contact your team?", dependencies);
    assert.deepEqual(queries, []);
    assert.equal(completed(), 0);
    assert.equal(answer.reply, contactFollowUp());
    assert.equal(answer.reply.includes(companyInfo.email), true);
    assert.equal(answer.reply.includes(companyInfo.phone), true);
  });

  it("still says a missing company fact is unavailable", async () => {
    const { dependencies, completed } = recording("The hourly rate is $80.", "");
    const answer = await answerVisitorQuestion("What is your exact hourly development rate?", dependencies);
    assert.equal(completed(), 0);
    assert.equal(answer.reply, MISSING_CONTEXT_REPLY);
    assert.equal(answer.reply.includes("$80"), false);
  });
});
