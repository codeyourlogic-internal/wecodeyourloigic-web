import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { ChatRuntimeError, answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { CLARIFICATION_REPLY, EMPTY_MODEL_REPLY, MISSING_CONTEXT_REPLY, MODEL_REFUSAL_REPLY, OUT_OF_SCOPE_REPLY, TRUNCATED_REPLY, contactFollowUp } from "@/lib/chat/output";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const QUESTION = "What services do you provide?";

function chunk(text: string, score = 0.8): RetrievedChunk {
  return {
    id: "company-knowledge:abc:0",
    text,
    score,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "abc",
    chunkIndex: 0,
    title: "company-knowledge",
  };
}

function result(chunks: RetrievedChunk[]): RetrievalResult {
  return {
    question: QUESTION,
    topK: 3,
    namespace: "company-knowledge",
    chunks,
  };
}

function stopped(content: string) {
  return {
    content,
    response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
  };
}

describe("chat orchestration", () => {
  it("retrieves company knowledge and returns the validated model text", async () => {
    let retrieved = 0;
    let promptQuestion = "";
    const answer = await answerVisitorQuestion(QUESTION, {
      retrieve: async (question) => {
        retrieved += 1;
        assert.equal(question, QUESTION);
        return result([chunk("The team builds websites.")]);
      },
      complete: async (prompt) => {
        promptQuestion = prompt.user;
        return stopped("The team builds websites.");
      },
    });
    assert.equal(retrieved, 1);
    assert.match(promptQuestion, /The team builds websites\./);
    assert.match(promptQuestion, /What services do you provide\?/);
    assert.equal(answer.reply, "The team builds websites.");
    assert.equal(answer.action, "answer_from_knowledge");
    assert.equal(answer.assistant.kind, "informational");
  });

  it("does not call the model when retrieval returns no chunks", async () => {
    let completed = 0;
    const answer = await answerVisitorQuestion(QUESTION, {
      retrieve: async () => result([]),
      complete: async () => {
        completed += 1;
        return stopped("invented");
      },
    });
    assert.equal(completed, 0);
    assert.equal(answer.reply, MISSING_CONTEXT_REPLY);
    assert.equal(answer.action, "missing_context");
    assert.equal(answer.reply.includes("invented"), false);
  });

  it("sends a low cosine score through without applying a cutoff", async () => {
    let sawExcerpt = false;
    const answer = await answerVisitorQuestion(QUESTION, {
      retrieve: async () => result([chunk("Only this excerpt.", 0.01)]),
      complete: async (prompt) => {
        sawExcerpt = prompt.user.includes("Only this excerpt.");
        return stopped("The information is not available in the company knowledge you can use.");
      },
    });
    assert.equal(sawExcerpt, true);
    assert.match(answer.reply, /not available/);
  });

  it("asks for clarification without retrieval", async () => {
    let called = 0;
    const answer = await answerVisitorQuestion("What is the price?", {
      retrieve: async () => {
        called += 1;
        return result([]);
      },
      complete: async () => {
        called += 1;
        return stopped("5000");
      },
    });
    assert.equal(called, 0);
    assert.equal(answer.reply, CLARIFICATION_REPLY);
    assert.equal(answer.assistant.kind, "clarification");
    assert.equal(answer.reply.includes("5000"), false);
  });

  it("answers an out-of-scope question without retrieval or a model call", async () => {
    let called = 0;
    const answer = await answerVisitorQuestion("Who will win the next cricket match?", {
      retrieve: async () => {
        called += 1;
        return result([]);
      },
      complete: async () => {
        called += 1;
        return stopped("France");
      },
    });
    assert.equal(called, 0);
    assert.equal(answer.reply, OUT_OF_SCOPE_REPLY);
    assert.equal(answer.assistant.kind, "out_of_scope");
  });

  it("hides a provider failure", async () => {
    await assert.rejects(
      () =>
        answerVisitorQuestion(QUESTION, {
          retrieve: async () => {
            throw new Error(`sk-secret ${QUESTION}`);
          },
          complete: async () => stopped("nope"),
        }),
      (error: unknown) => {
        assert.ok(error instanceof ChatRuntimeError);
        assert.equal(error.message.includes("sk-secret"), false);
        assert.equal(error.message.includes(QUESTION), false);
        return true;
      },
    );
    await assert.rejects(
      () =>
        answerVisitorQuestion(QUESTION, {
          retrieve: async () => result([chunk("Websites.")]),
          complete: async () => {
            throw new Error("sk-secret provider down");
          },
        }),
      (error: unknown) => error instanceof ChatRuntimeError && !error.message.includes("sk-secret"),
    );
  });

  it("replaces an empty, refused, or truncated model response", async () => {
    const deps = (raw: unknown) => ({
      retrieve: async () => result([chunk("Websites.")]),
      complete: async () => raw,
    });
    const empty = await answerVisitorQuestion(QUESTION, deps(stopped("  ")));
    assert.equal(empty.reply, EMPTY_MODEL_REPLY);
    const refused = await answerVisitorQuestion(
      QUESTION,
      deps({
        content: "partial",
        additional_kwargs: { refusal: "hidden policy" },
        response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
      }),
    );
    assert.equal(refused.reply, MODEL_REFUSAL_REPLY);
    assert.equal(refused.reply.includes("hidden policy"), false);
    const truncated = await answerVisitorQuestion(
      QUESTION,
      deps({
        content: "A partial price is 5000",
        response_metadata: { finish_reason: "length", normalized_finish_reason: "length" },
      }),
    );
    assert.equal(truncated.reply, TRUNCATED_REPLY);
    assert.equal(truncated.reply.includes("5000"), false);
  });

  it("keeps a price stated in the excerpt and drops an invented price", async () => {
    const supported = await answerVisitorQuestion(QUESTION, {
      retrieve: async () => result([chunk("Website packages start at $5,000.")]),
      complete: async () => stopped("Website packages start at USD 5,000.00."),
    });
    assert.equal(supported.reply, "Website packages start at USD 5,000.00.");
    assert.equal(supported.action, "answer_from_knowledge");

    const invented = await answerVisitorQuestion(QUESTION, {
      retrieve: async () => result([chunk("The team completed 5000 projects.")]),
      complete: async () => stopped("Website packages start at $5,000."),
    });
    assert.equal(invented.reply, MISSING_CONTEXT_REPLY);
    assert.equal(invented.action, "missing_context");
    assert.equal(invented.reply.includes("$5,000"), false);
  });

  it("keeps an explicit denial and still blocks an unsupported guarantee", async () => {
    const denial = await answerVisitorQuestion(QUESTION, {
      retrieve: async () => result([chunk("The team builds websites.")]),
      complete: async () => stopped("We do not guarantee delivery in 24 hours, and we are not ISO 27001 certified."),
    });
    assert.equal(denial.reply, "We do not guarantee delivery in 24 hours, and we are not ISO 27001 certified.");
    assert.equal(denial.action, "answer_from_knowledge");

    const invented = await answerVisitorQuestion(QUESTION, {
      retrieve: async () => result([chunk("The team builds websites.")]),
      complete: async () => stopped("We guarantee delivery in 24 hours."),
    });
    assert.equal(invented.reply, MISSING_CONTEXT_REPLY);
    assert.equal(invented.reply.includes("guarantee"), false);
  });

  it("replaces website contact guidance and keeps the unavailable explanation", async () => {
    const answer = await answerVisitorQuestion(
      "I want an e-commerce app, tell me the steps to contact the team.",
      {
        retrieve: async () => result([chunk("The team builds custom applications.")]),
        complete: async () =>
          stopped(
            "The information on contacting the team for an e-commerce app is not available in the company knowledge I can use. You may want to check the website directly for contact details or further instructions.",
          ),
      },
    );
    assert.equal(
      answer.reply,
      `The information on contacting the team for an e-commerce app is not available in the company knowledge I can use. ${contactFollowUp()}`,
    );
    assert.equal(answer.reply.includes("check the website"), false);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("adds the approved contact line when an answer tells the visitor to reach the team", async () => {
    const answer = await answerVisitorQuestion("How can I get a quotation for my project?", {
      retrieve: async () => result([chunk("Share the project through the contact form for a quotation.")]),
      complete: async () =>
        stopped("Share your project through the contact form and the team will send a quotation."),
    });
    assert.match(answer.reply, /^Share your project through the contact form and the team will send a quotation\. /);
    assert.match(answer.reply, new RegExp(contactFollowUp().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("leaves a project answer unchanged when it does not discuss contacting the team", async () => {
    const answer = await answerVisitorQuestion("I want a CRM for my website.", {
      retrieve: async () => result([chunk("The team builds custom CRM systems.")]),
      complete: async () => stopped("CodeYourLogic builds custom CRM systems for websites."),
    });
    assert.equal(answer.reply, "CodeYourLogic builds custom CRM systems for websites.");
  });

  it("does not pass a custom topK around the Phase 9 retriever", () => {
    const source = readFileSync("src/lib/chat/runtime.ts", "utf8");
    assert.equal(source.includes("retrieveChatKnowledge"), true);
    assert.equal(source.includes("topK"), false);
    assert.equal(source.includes("text-embedding-3-small"), false);
    const model = readFileSync("src/lib/chat/chat-model.ts", "utf8");
    assert.match(model, /maxRetries: CHAT_MAX_RETRIES/);
    assert.equal(model.includes("gpt-"), false);
  });
});
