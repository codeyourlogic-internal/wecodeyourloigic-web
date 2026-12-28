import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { companyInfo } from "@/data/site";
import { LEAD_ASK_BOTH } from "@/lib/chat/lead-collection";
import { answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { classifyVisitorIntentLocal } from "@/lib/chat/visitor-intent";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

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

function result(question: string): RetrievalResult {
  return { question, topK: 3, namespace: "company-knowledge", chunks: [chunk("The team builds websites and CRM systems.")] };
}

const dependencies = {
  retrieve: async (question: string) => result(question),
  complete: async () => ({ content: "We build websites and CRM systems.", response_metadata: { finish_reason: "stop" } }),
};

const CRM_HISTORY = [
  { role: "visitor" as const, text: "Do you build custom CRM?" },
  { role: "assistant" as const, text: "Yes. We build custom CRM systems around your sales process." },
];

const TECH_HISTORY = [
  { role: "visitor" as const, text: "How do I connect React to an API?" },
  { role: "assistant" as const, text: "A React app can call an API over HTTP." },
];

describe("generalised visitor intent", () => {
  const connectMessages = [
    "Connect.",
    "I want to talk to someone.",
    "Can we discuss my requirements?",
    "I am interested in working with your company.",
    "I would like to discuss my requirements with someone.",
    "Can someone guide me?",
    "Please arrange a call.",
    "I would like to move forward.",
    "Can your team help me with this?",
    "I want to discuss the next steps.",
    "Please get in touch.",
    "I need someone to contact me.",
    "lets connect",
    "please connect",
    "Mind if we hop on a quick call?",
    "Could a specialist walk me through this?",
    "I'd like a human to follow up.",
  ];

  for (const message of connectMessages) {
    it(`asks for email and phone for unseen connect wording: ${message}`, async () => {
      let retrieved = 0;
      const answer = await answerVisitorQuestion(message, {
        retrieve: async (question) => {
          retrieved += 1;
          return result(question);
        },
        complete: async () => ({ content: "unused", response_metadata: { finish_reason: "stop" } }),
      });
      assert.equal(retrieved, 0);
      assert.equal(answer.collectLead, true);
      assert.match(answer.reply, /email address and phone number/);
      assert.equal(answer.reply.includes(companyInfo.email), false);
    });
  }

  it("treats a short connect follow-up after a CRM chat as visitor connect intent", async () => {
    const answer = await answerVisitorQuestion("connect", dependencies, { history: CRM_HISTORY });
    assert.equal(answer.collectLead, true);
    assert.equal(answer.reply, LEAD_ASK_BOTH);
  });

  it("keeps a short connect follow-up technical when the conversation is about integration", async () => {
    const decision = classifyVisitorIntentLocal("connect", TECH_HISTORY);
    assert.equal(decision.kind, "technical");
    const answer = await answerVisitorQuestion("connect", dependencies, { history: TECH_HISTORY });
    assert.equal(answer.collectLead, undefined);
    assert.equal(answer.reply.includes("email address and phone number"), false);
  });

  const companyQuestions = [
    "What is your email?",
    "What is your phone number?",
    "How can I contact your company?",
    "How can I reach your team?",
  ];

  for (const message of companyQuestions) {
    it(`returns published company details for: ${message}`, async () => {
      const answer = await answerVisitorQuestion(message, dependencies);
      assert.equal(answer.collectLead, undefined);
      assert.equal(answer.reply.includes(companyInfo.email) || answer.reply.includes(companyInfo.phone), true);
      assert.equal(answer.reply.includes("Please share your email address"), false);
    });
  }

  const technicalQuestions = [
    "How do I connect React to an API?",
    "How can I connect MongoDB to Node.js?",
    "How do I integrate a payment gateway?",
  ];

  for (const message of technicalQuestions) {
    it(`does not start lead collection for technical wording: ${message}`, async () => {
      const answer = await answerVisitorQuestion(message, dependencies);
      assert.equal(answer.collectLead, undefined);
      assert.equal(answer.reply.includes("Please share your email address and phone number"), false);
    });
  }

  it("does not treat a statement of interest as a connect request", async () => {
    const answer = await answerVisitorQuestion("I am interested in your services.", dependencies);
    assert.equal(answer.collectLead, undefined);
    assert.equal(answer.reply.includes("Please share your email address and phone number"), false);
  });

  it("answers a project discussion request that also names a project", async () => {
    const answer = await answerVisitorQuestion("I have a project that I would like to discuss.", dependencies);
    assert.equal(answer.collectLead, true);
    assert.match(answer.reply, /email address and phone number/);
  });

  it("answers a service question before asking for contact details", async () => {
    const answer = await answerVisitorQuestion("I need a CRM and I want to talk to someone.", dependencies);
    assert.equal(answer.collectLead, true);
    assert.match(answer.reply, /websites|CRM/i);
    assert.match(answer.reply, /email address and phone number/);
  });

  it("uses the planner for an uncertain connect turn", async () => {
    let planned = 0;
    const answer = await answerVisitorQuestion("Can we proceed?", {
      ...dependencies,
      plan: async () => {
        planned += 1;
        return {
          intent: "visitor_connect",
          topicRelation: "new",
          subject: null,
          needsKnowledge: false,
          searchQuery: null,
          confidence: "high",
        };
      },
    });
    assert.equal(planned, 1);
    assert.equal(answer.collectLead, true);
    assert.equal(answer.reply, LEAD_ASK_BOTH);
  });

  it("does not start lead collection for homework help", async () => {
    const decision = classifyVisitorIntentLocal("Can you help me with my history homework?");
    assert.notEqual(decision.kind, "visitor_connect");
    const answer = await answerVisitorQuestion("Can you help me with my history homework?", dependencies);
    assert.equal(answer.collectLead, undefined);
    assert.equal(answer.reply.includes("Please share your email address and phone number"), false);
  });

  const heldOutConnect = [
    "Would someone from your side ring me back?",
    "I'd appreciate a conversation with your people.",
    "Let's set up time to talk through what we need.",
    "Please have a person get back to me.",
  ];

  for (const message of heldOutConnect) {
    it(`uses semantic classification for held-out wording: ${message}`, async () => {
      let classified = 0;
      const local = classifyVisitorIntentLocal(message);
      const answer = await answerVisitorQuestion(message, {
        ...dependencies,
        plan: async () => {
          classified += 1;
          return {
            intent: "visitor_connect",
            topicRelation: "new",
            subject: null,
            needsKnowledge: false,
            searchQuery: null,
            confidence: "high",
          };
        },
      });
      assert.equal(classified, 1);
      if (!local.uncertain) assert.equal(local.kind, "visitor_connect");
      assert.equal(answer.collectLead, true);
      assert.match(answer.reply, /email address and phone number/);
    });
  }

  const heldOutNotConnect = [
    "How does API communication work?",
    "I am looking at your website services.",
    "Can you help me build a CRM?",
    "What is the capital of France?",
  ];

  for (const message of heldOutNotConnect) {
    it(`does not treat held-out non-connect wording as a lead request: ${message}`, async () => {
      const answer = await answerVisitorQuestion(message, dependencies);
      assert.equal(answer.collectLead, undefined);
      assert.equal(answer.reply.includes("Please share your email address and phone number"), false);
    });
  }

  it("lets the planner decide a company email question without starting lead collection", async () => {
    let planned = 0;
    const answer = await answerVisitorQuestion("What is your email?", {
      ...dependencies,
      plan: async () => {
        planned += 1;
        return {
          intent: "company_contact",
          topicRelation: "new",
          subject: null,
          needsKnowledge: false,
          searchQuery: null,
          confidence: "high",
        };
      },
    });
    assert.equal(planned, 1);
    assert.equal(answer.reply, `The email address is ${companyInfo.email}.`);
  });
});
