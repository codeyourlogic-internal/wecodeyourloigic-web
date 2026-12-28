import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { MISSING_CONTEXT_REPLY } from "@/lib/chat/output";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

function chunk(text: string, chunkIndex = 0): RetrievedChunk {
  return {
    id: `company-knowledge:abc:${chunkIndex}`,
    text,
    score: 0.7,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "abc",
    chunkIndex,
    title: "company-knowledge",
  };
}

function stopped(content: string) {
  return {
    content,
    response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
  };
}

describe("retrieval grounding regressions", () => {
  it("searches a service paraphrase with the measured services query", async () => {
    const queries: string[] = [];
    const answer = await answerVisitorQuestion("What kind of work does your team take on?", {
      retrieve: async (question) => {
        queries.push(question);
        const result: RetrievalResult = {
          question,
          topK: 3,
          namespace: "company-knowledge",
          chunks: [chunk("What services do you provide? Web Development, Mobile Development, and Custom CRM and ERP.")],
        };
        return result;
      },
      complete: async () => stopped("We take on web development, mobile development, and custom CRM and ERP work."),
    });
    assert.deepEqual(queries, ["What services does CodeYourLogic provide?"]);
    assert.match(answer.reply, /web development/i);
  });

  it("does not guess an engineer count when the excerpts lack the published figure", async () => {
    let completed = 0;
    const answer = await answerVisitorQuestion("How many engineers work at CodeYourLogic?", {
      retrieve: async (question) => ({
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [chunk("What does CodeYourLogic do? It builds web and mobile software.")],
      }),
      complete: async () => {
        completed += 1;
        return stopped("We have 80 engineers.");
      },
    });
    assert.equal(completed, 0);
    assert.equal(answer.reply, MISSING_CONTEXT_REPLY);
    assert.equal(answer.reply.includes("80"), false);
  });

  it("keeps the published engineer qualification when the figure is supported", async () => {
    const answer = await answerVisitorQuestion("How many engineers work at CodeYourLogic?", {
      retrieve: async (question) => ({
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [
          chunk(
            "The website publishes these descriptors, and it says they are not audited service levels: 50+ engineers.",
            5,
          ),
        ],
      }),
      complete: async () => stopped("The website publishes 50+ engineers."),
    });
    assert.match(answer.reply, /50\+ engineers/);
    assert.match(answer.reply, /not an audited guarantee or a contract term/);
  });

  it("runs a second search only when a multi-part question is missing one part", async () => {
    const queries: string[] = [];
    const answer = await answerVisitorQuestion("Do you build websites, and which technologies do you use?", {
      retrieve: async (question) => {
        queries.push(question);
        const chunks =
          /technolog/i.test(question) && !/website/i.test(question)
            ? [chunk("What technologies do you use? Representative tools include React and Next.js.", 168)]
            : /website/i.test(question) && !/technolog/i.test(question)
              ? [chunk("Web development at CodeYourLogic is the service for software used in a browser.", 12)]
              : [chunk("What technologies do you use? Representative tools include React and Next.js.", 168)];
        return { question, topK: 3, namespace: "company-knowledge", chunks };
      },
      complete: async (prompt) => {
        assert.match(prompt.user, /Web development/);
        assert.match(prompt.user, /React and Next.js/);
        return stopped("Yes. We build websites, and the published examples include React and Next.js.");
      },
    });
    assert.equal(queries[0], "Do you build websites, and which technologies do you use?");
    assert.equal(queries.includes("Do you build websites?"), true);
    assert.match(answer.reply, /websites/i);
    assert.match(answer.reply, /React and Next.js/);
  });

  it("does not invent a guarantee, certification, or project list", async () => {
    const invented = await answerVisitorQuestion("What projects have you worked on?", {
      retrieve: async (question) => ({
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [chunk("Portfolio and published work. Featured work is on the homepage. There is no separate case-study route.", 159)],
      }),
      complete: async () => stopped("We completed 40 projects and we are HIPAA certified. We guarantee delivery."),
    });
    assert.equal(invented.action, "missing_context");
    assert.equal(invented.reply.includes("HIPAA"), false);
    assert.equal(invented.reply.includes("guarantee"), false);
  });
});
