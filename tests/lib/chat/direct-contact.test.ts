import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { companyInfo } from "@/data/site";
import { answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { CLARIFICATION_REPLY, contactFollowUp } from "@/lib/chat/output";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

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

function result(question: string, chunks: RetrievedChunk[]): RetrievalResult {
  return { question, topK: 3, namespace: "company-knowledge", chunks };
}

function stopped(content: string) {
  return {
    content,
    response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
  };
}

describe("direct contact answers", () => {
  const phoneQuestions = [
    "Phone number",
    "Phone number /",
    "phone number...",
    "PHONE NUMBER",
    "phone-number",
    "Phone no",
    "Contact number",
    "Mobile number",
    "What is your phone number?",
    "What is your contact number?",
    "What's your number?",
    "Can I get your number?",
    "How can I call you?",
  ];
  const emailQuestions = [
    "Email address",
    "What is your email?",
    "Share your email.",
    "Can I email your team?",
  ];
  const bothQuestions = [
    "How can I contact your company?",
    "How can I reach your team?",
    "How to connect?",
    "Connect?",
    "I want to connect with your team.",
    "How can I get in touch?",
    "Can you share your contact details?",
    "I want to speak to someone.",
  ];

  for (const question of phoneQuestions) {
    it(`returns the approved phone number for "${question}" without retrieval or the answer model`, async () => {
      let retrieved = 0;
      let completed = 0;
      const answer = await answerVisitorQuestion(question, {
        retrieve: async () => {
          retrieved += 1;
          return result(question, [chunk("The team builds websites.")]);
        },
        complete: async () => {
          completed += 1;
          return stopped("The phone number is not available.");
        },
      });
      assert.equal(retrieved, 0);
      assert.equal(completed, 0);
      assert.equal(answer.reply, `The phone number is ${companyInfo.phone}.`);
      assert.equal(answer.reply.includes("not available"), false);
      assert.equal(answer.assistant.intent, "CONTACT_REQUEST");
    });
  }

  for (const question of emailQuestions) {
    it(`returns the approved email for "${question}" without retrieval or the answer model`, async () => {
      let retrieved = 0;
      let completed = 0;
      const answer = await answerVisitorQuestion(question, {
        retrieve: async () => {
          retrieved += 1;
          return result(question, []);
        },
        complete: async () => {
          completed += 1;
          return stopped("The email is not available.");
        },
      });
      assert.equal(retrieved, 0);
      assert.equal(completed, 0);
      assert.equal(answer.reply, `The email address is ${companyInfo.email}.`);
      assert.equal(answer.reply.includes("not available"), false);
    });
  }

  for (const question of bothQuestions) {
    it(`returns both approved contact methods for "${question}"`, async () => {
      let retrieved = 0;
      let completed = 0;
      const answer = await answerVisitorQuestion(question, {
        retrieve: async () => {
          retrieved += 1;
          return result(question, [chunk("Call the office.")]);
        },
        complete: async () => {
          completed += 1;
          return stopped("I don't have that information.");
        },
      });
      assert.equal(retrieved, 0);
      assert.equal(completed, 0);
      assert.equal(answer.reply, contactFollowUp());
      assert.equal(answer.reply.includes(companyInfo.email), true);
      assert.equal(answer.reply.includes(companyInfo.phone), true);
      assert.equal(answer.reply.includes("not available"), false);
    });
  }

  const technicalConnections = [
    "How do I connect React to an API?",
    "How do I connect my website to a payment gateway?",
  ];

  for (const question of technicalConnections) {
    it(`keeps a technical connection question on the answer path: "${question}"`, async () => {
      let retrieved = 0;
      const answer = await answerVisitorQuestion(question, {
        retrieve: async () => {
          retrieved += 1;
          return result(question, [chunk("An API connects an application to another system.")]);
        },
        complete: async () => stopped("An API connects an application to another system."),
      });
      assert.equal(retrieved, 1);
      assert.equal(answer.reply.includes(companyInfo.phone), false);
      assert.equal(answer.action, "answer_from_knowledge");
    });
  }

  const projectCommunication = [
    "Can I connect with your team twice a week to discuss progress?",
    "Can I connect with the team twice or thrice a week to know about development going on?",
    "Will the team connect with me or have a meeting twice or thrice a week to know how work is going on?",
    "Can I schedule regular meetings with your development team?",
    "How frequently will I receive project updates?",
    "Can I speak with someone about my project?",
  ];

  for (const question of projectCommunication) {
    it(`answers a project-communication question instead of returning only contact details: "${question}"`, async () => {
      let retrieved = 0;
      const answer = await answerVisitorQuestion(question, {
        retrieve: async () => {
          retrieved += 1;
          return result(question, [chunk("The team reviews progress during the engagement.")]);
        },
        complete: async () => stopped("Progress is reviewed during the engagement."),
      });
      assert.equal(retrieved, 1);
      assert.equal(answer.reply.includes("Progress is reviewed during the engagement."), true);
      const asksToMeet = /schedule regular meetings/i.test(question);
      assert.equal(answer.reply.includes(companyInfo.phone), asksToMeet);
      if (asksToMeet) assert.equal(answer.reply.includes(contactFollowUp()), true);
    });
  }

  it("does not treat an unrelated question as a contact-detail request", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion("What services do you offer?", {
      retrieve: async (question) => {
        retrieved += 1;
        assert.equal(question, "What services do you offer?");
        return result(question, [chunk("The team builds websites.")]);
      },
      complete: async () => stopped("The team builds websites."),
    });
    assert.equal(retrieved, 1);
    assert.equal(answer.reply, "The team builds websites.");
    assert.equal(answer.reply.includes(companyInfo.phone), false);
  });

  it("keeps project questions that mention contact on the retrieval path", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion("How can I get a quotation for my project?", {
      retrieve: async (question) => {
        retrieved += 1;
        assert.equal(question, "How can I get a quotation for my project?");
        return result(question, [chunk("Share the project through the contact form for a quotation.")]);
      },
      complete: async () => stopped("Share your project through the contact form and the team will send a quotation."),
    });
    assert.equal(retrieved, 1);
    assert.match(answer.reply, /Share your project through the contact form and the team will send a quotation\./);
    assert.equal(answer.reply.includes(companyInfo.email), true);
    assert.equal(answer.reply.includes(companyInfo.phone), true);
  });

  it("still asks for clarification when a short question has no history", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion("Tell me more.", {
      retrieve: async () => {
        retrieved += 1;
        return result("Tell me more.", [chunk("The team builds websites.")]);
      },
      complete: async () => stopped("Everything about the company."),
    });
    assert.equal(retrieved, 0);
    assert.equal(answer.reply, CLARIFICATION_REPLY);
  });
});
