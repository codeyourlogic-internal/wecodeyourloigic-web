import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { companyInfo } from "@/data/site";
import { directContactKind } from "@/lib/chat/direct-contact";
import { answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { contactFollowUp } from "@/lib/chat/output";
import type { ConversationTurn } from "@/lib/chat/conversation-context";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const CRM_QUESTION =
  "I want a CRM for my company, how can I connect with team and how much time will it take to built the CRM";

const CRM_EXCERPT = [
  "CRM development at CodeYourLogic is part of the custom CRM and ERP service.",
  "The published custom CRM offering is customer records, pipelines, and follow-ups.",
  "No guaranteed delivery date is published. The calendar is part of the proposal.",
  "The time depends on the requirements, modules, integrations, and scope.",
].join(" ");

function chunk(text: string): RetrievedChunk {
  return {
    id: "company-knowledge:abc:0",
    text,
    score: 0.7,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "abc",
    chunkIndex: 0,
    title: "company-knowledge",
  };
}

function result(question: string, chunks: RetrievedChunk[]): RetrievalResult {
  return { question, topK: 3, namespace: "company-knowledge", chunks };
}

function stopped(content: string) {
  return {
    content,
    response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
  };
}

const CRM_HISTORY: ConversationTurn[] = [
  { role: "visitor", text: "I want a CRM for my company." },
  { role: "assistant", text: "CodeYourLogic can build a custom CRM around your sales process." },
];

describe("compound CRM enquiry", () => {
  it("does not classify the reported CRM, contact, and timeline question as contact-only", () => {
    assert.equal(directContactKind(CRM_QUESTION), null);
  });

  it("answers the CRM request, the timeline, and how to connect", async () => {
    let retrieved = 0;
    let seenQuery = "";
    const model = [
      "**CRM Development**",
      "",
      "CodeYourLogic builds a custom CRM around customer records, pipelines, and follow-ups.",
      "",
      "**Development Timeline**",
      "",
      "The time depends on the requirements, modules, integrations, and scope. No fixed duration is published.",
    ].join("\n");
    const answer = await answerVisitorQuestion(CRM_QUESTION, {
      retrieve: async (question) => {
        retrieved += 1;
        seenQuery = question;
        return result(question, [chunk(CRM_EXCERPT)]);
      },
      complete: async () => stopped(model),
    });
    assert.equal(directContactKind(CRM_QUESTION), null);
    assert.equal(retrieved, 1);
    assert.equal(seenQuery, CRM_QUESTION);
    assert.match(answer.reply, /custom CRM/i);
    assert.match(answer.reply, /pipelines/);
    assert.match(answer.reply, /depends on the requirements, modules, integrations, and scope/);
    assert.equal(/\b\d+\s+weeks?\b/i.test(answer.reply), false);
    assert.equal(answer.reply.includes(companyInfo.email), true);
    assert.equal(answer.reply.includes(companyInfo.phone), true);
    assert.equal(answer.reply.includes(contactFollowUp()), true);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("drops an invented CRM duration and still answers the other parts", async () => {
    const answer = await answerVisitorQuestion(CRM_QUESTION, {
      retrieve: async (question) => result(question, [chunk(CRM_EXCERPT)]),
      complete: async () =>
        stopped(
          "CodeYourLogic builds a custom CRM around customer records and pipelines. CodeYourLogic guarantees delivery in 6 weeks.",
        ),
    });
    assert.match(answer.reply, /custom CRM/i);
    assert.equal(answer.reply.includes("6 weeks"), false);
    assert.equal(answer.reply.includes(companyInfo.email), true);
    assert.equal(answer.reply.includes(companyInfo.phone), true);
  });
});

describe("other compound enquiries stay on the answer path", () => {
  const cases = [
    {
      question: "I want to develop a CRM. How can I contact your team?",
      reply: "CodeYourLogic builds a custom CRM for sales pipelines and follow-ups.",
    },
    {
      question: "I need a mobile application. How can I connect with your team and what will it cost?",
      reply: "CodeYourLogic builds native and cross-platform mobile applications. The fee is set in a proposal.",
    },
    {
      question: "I want an e-commerce website. How long will development take?",
      reply: "CodeYourLogic builds WooCommerce stores and custom e-commerce websites. The time depends on the requirements, modules, integrations, and scope.",
    },
    {
      question: "What is your email and do you develop custom ERP software?",
      reply: "CodeYourLogic develops custom ERP software for operations, purchasing, and finance.",
    },
    {
      question: "I need a website, an Android application and a CRM. Can your team build all three?",
      reply: [
        "CodeYourLogic can build these:",
        "",
        "- **Web Development:** Custom websites and web applications.",
        "- **Mobile Development:** Native Android applications.",
        "- **CRM Development:** Custom CRM systems for sales and follow-ups.",
      ].join("\n"),
    },
  ];

  for (const item of cases) {
    it(`retrieves and answers every part of "${item.question}"`, async () => {
      let retrieved = 0;
      const answer = await answerVisitorQuestion(item.question, {
        retrieve: async (question) => {
          retrieved += 1;
          assert.equal(question, item.question);
          return result(question, [chunk(`${CRM_EXCERPT} ${item.reply}`)]);
        },
        complete: async () => stopped(item.reply),
      });
      assert.equal(directContactKind(item.question), null);
      assert.equal(retrieved, 1);
      assert.equal(answer.reply.includes("I don't have that information"), false);
      assert.match(answer.reply, /CodeYourLogic/);
    });
  }

  it("keeps a website, an Android app, and a CRM in separate bullets", async () => {
    const reply = [
      "CodeYourLogic can build these:",
      "",
      "- **Web Development:** Custom websites and web applications.",
      "- **Mobile Development:** Native Android applications.",
      "- **CRM Development:** Custom CRM systems for sales and follow-ups.",
    ].join("\n");
    const answer = await answerVisitorQuestion(
      "I need a website, an Android application and a CRM. Can your team build all three?",
      {
        retrieve: async (question) => result(question, [chunk(reply)]),
        complete: async () => stopped(reply),
      },
    );
    assert.match(answer.reply, /\n- \*\*Web Development:\*\*/);
    assert.match(answer.reply, /\n- \*\*Mobile Development:\*\*/);
    assert.match(answer.reply, /\n- \*\*CRM Development:\*\*/);
    assert.equal(answer.reply.includes("Web Development:** Custom websites. - **Mobile"), false);
  });
});

describe("follow-ups keep the CRM subject", () => {
  it("answers how long it will take for the earlier CRM", async () => {
    let seenQuery = "";
    const answer = await answerVisitorQuestion(
      "How much time will it take?",
      {
        retrieve: async (question) => {
          seenQuery = question;
          return result(question, [chunk(CRM_EXCERPT)]);
        },
        complete: async () =>
          stopped("The time depends on the requirements, modules, integrations, and scope. No fixed duration is published."),
      },
      { history: CRM_HISTORY },
    );
    assert.match(seenQuery, /Timeline and duration for a CRM system/);
    assert.equal(seenQuery.includes("Pricing"), false);
    assert.match(answer.reply, /depends on the requirements/);
    assert.equal(/\b\d+\s+weeks?\b/i.test(answer.reply), false);
  });

  it("keeps the CRM subject when the follow-up is only how to connect", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion(
      "How can I connect with the team?",
      {
        retrieve: async () => {
          retrieved += 1;
          return result("unused", [chunk(CRM_EXCERPT)]);
        },
        complete: async () => stopped("This should not be called."),
      },
      { history: CRM_HISTORY },
    );
    assert.equal(retrieved, 0);
    assert.match(answer.reply, /CRM/);
    assert.equal(answer.reply.includes(companyInfo.email), true);
    assert.equal(answer.reply.includes(companyInfo.phone), true);
  });

  it("asks about CRM pricing instead of treating how much as a new subject", async () => {
    let seenQuery = "";
    const answer = await answerVisitorQuestion(
      "What about pricing?",
      {
        retrieve: async (question) => {
          seenQuery = question;
          return result(question, [chunk("No public price is published. The fee is set in a proposal.")]);
        },
        complete: async () => stopped("No public price is published. The fee is set in a proposal."),
      },
      { history: CRM_HISTORY },
    );
    assert.equal(seenQuery, "Pricing for a CRM system");
    assert.match(answer.reply, /proposal/);
    assert.equal(/\b\$\d/.test(answer.reply), false);
  });
});
