import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conversationalKind } from "@/lib/chat/greeting";
import { answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { SYSTEM_PROMPT } from "@/lib/chat/prompts";
import type { ConversationTurn } from "@/lib/chat/conversation-context";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

function chunk(text: string): RetrievedChunk {
  return {
    id: "company-knowledge:abc:0",
    text,
    score: 0.2,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "abc",
    chunkIndex: 0,
    title: "company-knowledge",
  };
}

function result(question: string): RetrievalResult {
  return {
    question,
    topK: 3,
    namespace: "company-knowledge",
    chunks: [chunk("CodeYourLogic offers UI and UX design and testing services with Selenium and Appium.")],
  };
}

function stopped(content: string) {
  return {
    content,
    response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
  };
}

describe("plain greetings", () => {
  for (const message of ["Hi", "hi!", "Hello", "Hey", "Good morning", "How are you?", "Thanks", "Thank you", "Okay", "Alright", "Bye", "Goodbye"]) {
    it(`answers "${message}" without retrieval or a guessed service`, async () => {
      let retrieved = 0;
      let completed = 0;
      const answer = await answerVisitorQuestion(message, {
        retrieve: async (question) => {
          retrieved += 1;
          return result(question);
        },
        complete: async () => {
          completed += 1;
          return stopped("Hi! It looks like you're curious about UI/UX design and testing services.");
        },
      });
      assert.ok(conversationalKind(message));
      assert.equal(retrieved, 0);
      assert.equal(completed, 0);
      assert.equal(/ui\/ux|testing|selenium|curious about/i.test(answer.reply), false);
      assert.match(answer.reply, /service|project|help|welcome|goodbye|welcome|ready|come back/i);
    });
  }

  it("uses the requested wording for Hi and Hello", async () => {
    const hi = await answerVisitorQuestion("Hi", {
      retrieve: async (question) => result(question),
      complete: async () => stopped("unused"),
    });
    const hello = await answerVisitorQuestion("Hello", {
      retrieve: async (question) => result(question),
      complete: async () => stopped("unused"),
    });
    assert.equal(hi.reply, "Hi! Welcome to CodeYourLogic. How can I help you today?");
    assert.equal(
      hello.reply,
      "Hello! How can I help you? Feel free to ask about our services or your project requirements.",
    );
    assert.notEqual(hi.reply, hello.reply);
  });
});

describe("a greeting that also asks a question", () => {
  for (const message of [
    "Hi, what services do you provide?",
    "Hello, I need a CRM for my company.",
    "Hey, can you develop an Android application?",
    "Good morning, how much does a website cost?",
  ]) {
    it(`retrieves for "${message}"`, async () => {
      let seen = "";
      const answer = await answerVisitorQuestion(message, {
        retrieve: async (question) => {
          seen = question;
          return result(question);
        },
        complete: async () => stopped("CodeYourLogic can discuss that with you."),
      });
      assert.equal(conversationalKind(message), null);
      assert.equal(seen, message);
      assert.match(answer.reply, /CodeYourLogic can discuss that/);
    });
  }
});

describe("greeting versus earlier subjects", () => {
  const uiHistory: ConversationTurn[] = [
    { role: "visitor", text: "Tell me about UI/UX design." },
    { role: "assistant", text: "UI covers screens and visual design. UX covers how easily someone can complete a task." },
  ];

  it("answers Hi after a UI/UX discussion as a greeting", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion(
      "Hi",
      {
        retrieve: async (question) => {
          retrieved += 1;
          return result(question);
        },
        complete: async () => stopped("It looks like you're curious about UI/UX design."),
      },
      { history: uiHistory },
    );
    assert.equal(retrieved, 0);
    assert.equal(answer.reply, "Hi! Welcome to CodeYourLogic. How can I help you today?");
  });

  it("keeps CRM pricing on the earlier CRM subject", async () => {
    let seen = "";
    await answerVisitorQuestion(
      "How much will it cost?",
      {
        retrieve: async (question) => {
          seen = question;
          return {
            ...result(question),
            chunks: [chunk("The fee for a custom CRM is set in a proposal.")],
          };
        },
        complete: async () => stopped("The fee is set in a proposal."),
      },
      {
        history: [
          { role: "visitor", text: "I need a CRM." },
          { role: "assistant", text: "CodeYourLogic can build a custom CRM." },
        ],
      },
    );
    assert.match(seen, /Pricing for a CRM system/);
  });

  it("continues the CRM after a greeting-plus-request", async () => {
    let seen = "";
    await answerVisitorQuestion(
      "Tell me more.",
      {
        retrieve: async (question) => {
          seen = question;
          return {
            ...result(question),
            chunks: [chunk("A custom CRM covers customer records and pipelines.")],
          };
        },
        complete: async () => stopped("A custom CRM covers customer records and pipelines."),
      },
      {
        history: [
          { role: "visitor", text: "Hi, I need a CRM." },
          { role: "assistant", text: "CodeYourLogic can build a custom CRM." },
        ],
      },
    );
    assert.match(seen, /More detail about a CRM system/);
  });
});

describe("interest assumptions", () => {
  it("tells the model that excerpts are not the visitor's interests", () => {
    assert.match(SYSTEM_PROMPT, /do not show what the visitor wants/i);
    assert.match(SYSTEM_PROMPT, /curious about, interested in, or looking for/i);
    assert.match(SYSTEM_PROMPT, /have not described any requirements/i);
  });
});
