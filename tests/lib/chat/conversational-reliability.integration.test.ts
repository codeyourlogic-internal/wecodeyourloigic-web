import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answerVisitorQuestion, type ChatOrchestratorDependencies } from "@/lib/chat/orchestrate";
import { CLARIFICATION_REPLY, MISSING_CONTEXT_REPLY, OUT_OF_SCOPE_REPLY } from "@/lib/chat/output";
import type { ConversationTurn } from "@/lib/chat/conversation-context";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const SAFE = "The team builds websites and mobile applications.";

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

function harness(options?: { reply?: string; excerpt?: string; contextualize?: ChatOrchestratorDependencies["contextualize"] }) {
  const queries: string[] = [];
  const prompts: string[] = [];
  const dependencies: ChatOrchestratorDependencies = {
    retrieve: async (question) => {
      queries.push(question);
      const result: RetrievalResult = {
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: options?.excerpt === "" ? [] : [chunk(options?.excerpt ?? SAFE)],
      };
      return result;
    },
    complete: async (prompt) => {
      prompts.push(prompt.user);
      return stopped(options?.reply ?? "Here is a useful explanation of the subject.");
    },
    contextualize: options?.contextualize,
  };
  return { queries, prompts, dependencies };
}

async function turn(message: string, history: ConversationTurn[], dependencies: ChatOrchestratorDependencies) {
  const answer = await answerVisitorQuestion(message, dependencies, { history });
  return {
    answer,
    history: [...history, { role: "visitor" as const, text: message }, { role: "assistant" as const, text: answer.reply }],
  };
}

describe("conversational reliability", () => {
  it("keeps a local follow-up subject when the contextualizer says the message is standalone", async () => {
    const { queries, dependencies } = harness({
      contextualize: async () => ({ action: "standalone" }),
    });
    const history: ConversationTurn[] = [
      { role: "visitor", text: "What services do you provide?" },
      { role: "assistant", text: "The team builds websites and mobile applications." },
    ];
    const answer = await answerVisitorQuestion("Can you tell me more?", dependencies, { history });
    assert.equal(queries.length, 1);
    assert.match(queries[0], /services offered by CodeYourLogic/i);
    assert.equal(answer.action, "answer_from_knowledge");
    assert.equal(answer.reply, "Here is a useful explanation of the subject.");
  });

  it("resolves 'do you use it' to the earlier technology and blocks an unsupported yes", async () => {
    const { queries, prompts, dependencies } = harness({
      excerpt: SAFE,
      reply: "Yes, we use Flutter.",
    });
    const history: ConversationTurn[] = [
      { role: "visitor", text: "What is Flutter?" },
      { role: "assistant", text: "Flutter is a cross-platform development framework." },
    ];
    const answer = await answerVisitorQuestion("Do you use it?", dependencies, { history });
    assert.match(queries[0], /Flutter/i);
    assert.match(prompts[0], /What is Flutter\?/);
    assert.match(prompts[0], /Do you use it\?/);
    assert.equal(answer.reply.includes("we use Flutter"), false);
    assert.equal(answer.action, "missing_context");
  });

  it("keeps a supported technology answer when the excerpt names it", async () => {
    const { dependencies } = harness({
      excerpt: "The team uses Flutter for mobile applications.",
      reply: "Yes, the team uses Flutter.",
    });
    const history: ConversationTurn[] = [
      { role: "visitor", text: "What is Flutter?" },
      { role: "assistant", text: "Flutter is a cross-platform development framework." },
    ];
    const answer = await answerVisitorQuestion("Do you use it?", dependencies, { history });
    assert.match(answer.reply, /Flutter/);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("switches to CRM and keeps later follow-ups on CRM", async () => {
    const { queries, dependencies } = harness();
    let history: ConversationTurn[] = [];
    ({ history } = await turn("Tell me about mobile development.", history, dependencies));
    ({ history } = await turn("What about CRM?", history, dependencies));
    const more = await turn("Tell me more.", history, dependencies);
    history = more.history;
    const example = await turn("Give me an example.", history, dependencies);
    assert.match(queries.at(-2) ?? "", /CRM/i);
    assert.match(queries.at(-1) ?? "", /CRM/i);
    assert.equal(example.answer.action, "answer_from_knowledge");
  });

  it("asks which subject is meant when two remain open", async () => {
    const { queries, dependencies } = harness();
    const history: ConversationTurn[] = [
      { role: "visitor", text: "Explain mobile applications and CRM." },
      { role: "assistant", text: "Mobile applications and CRM are different kinds of software." },
    ];
    const answer = await answerVisitorQuestion("Tell me more about that.", dependencies, { history });
    assert.equal(queries.length, 0);
    assert.equal(answer.reply, CLARIFICATION_REPLY);
  });

  it("answers an explicitly named subject without clarification", async () => {
    const { queries, dependencies } = harness();
    const history: ConversationTurn[] = [
      { role: "visitor", text: "Discuss mobile development and CRM." },
      { role: "assistant", text: "Mobile applications and CRM are different kinds of software." },
    ];
    const answer = await answerVisitorQuestion("Give me an example of CRM.", dependencies, { history });
    assert.equal(queries.length, 1);
    assert.match(queries[0], /CRM/);
    assert.equal(answer.reply, "Here is a useful explanation of the subject.");
  });

  it("continues the service the visitor just chose", async () => {
    const { queries, dependencies } = harness();
    const history: ConversationTurn[] = [
      { role: "visitor", text: "What services do you provide?" },
      { role: "assistant", text: "Which service are you interested in?" },
      { role: "visitor", text: "Mobile app development." },
      { role: "assistant", text: "Mobile application development covers phones and tablets." },
    ];
    const answer = await answerVisitorQuestion("Tell me more.", dependencies, { history });
    assert.match(queries[0], /mobile application development/i);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("does not invent a timeline or a guarantee for a pronoun follow-up", async () => {
    const timeline = harness({ reply: "It takes 3 weeks." });
    const history: ConversationTurn[] = [
      { role: "visitor", text: "Tell me about CRM development." },
      { role: "assistant", text: "A CRM system stores customer records." },
    ];
    const duration = await answerVisitorQuestion("How long does it take?", timeline.dependencies, { history });
    assert.equal(duration.reply.includes("3 weeks"), false);
    assert.equal(duration.action, "missing_context");

    const guarantee = harness({ reply: "Yes, we guarantee it." });
    const promised = await answerVisitorQuestion("Can you guarantee it?", guarantee.dependencies, { history });
    assert.equal(promised.reply.includes("guarantee it"), false);
  });

  it("does not invent a price for a pronoun follow-up", async () => {
    const { dependencies } = harness({ reply: "It costs Rs. 80,000." });
    const history: ConversationTurn[] = [
      { role: "visitor", text: "Tell me about e-commerce development." },
      { role: "assistant", text: "An e-commerce website lets customers browse and pay online." },
    ];
    const answer = await answerVisitorQuestion("How much does it cost?", dependencies, { history });
    assert.equal(answer.reply.includes("80,000"), false);
    assert.equal(answer.action, "missing_context");
  });

  it("resumes websites when the visitor says so", async () => {
    const { queries, dependencies } = harness();
    let history: ConversationTurn[] = [];
    ({ history } = await turn("Discuss web development.", history, dependencies));
    ({ history } = await turn("What about CRM?", history, dependencies));
    ({ history } = await turn("What modules can it include?", history, dependencies));
    const seo = await turn("Going back to websites, what about SEO?", history, dependencies);
    assert.match(queries.at(-1) ?? "", /websites/i);
    assert.match(queries.at(-1) ?? "", /SEO/i);
    assert.equal(seo.answer.action, "answer_from_knowledge");
  });

  it("declines unrelated trivia after a company discussion and still answers the next company question", async () => {
    const { queries, dependencies } = harness();
    let history: ConversationTurn[] = [];
    ({ history } = await turn("What services do you provide?", history, dependencies));
    const trivia = await turn("What is the capital of India?", history, dependencies);
    history = trivia.history;
    const company = await turn("Do you develop websites?", history, dependencies);
    assert.equal(trivia.answer.reply, OUT_OF_SCOPE_REPLY);
    assert.equal(company.answer.action, "answer_from_knowledge");
    assert.match(queries.at(-1) ?? "", /websites/i);
  });

  it("explains a software concept when retrieval is empty and does not claim the company uses it", async () => {
    const { dependencies } = harness({
      excerpt: "",
      reply: "React is a JavaScript library for building user interfaces. CodeYourLogic uses React.",
    });
    const answer = await answerVisitorQuestion("What is React?", dependencies);
    assert.match(answer.reply, /JavaScript library/);
    assert.equal(answer.reply.includes("CodeYourLogic uses React"), false);
    assert.notEqual(answer.reply, MISSING_CONTEXT_REPLY);
  });

  const followUps = ["tell me more pls", "can u explain", "show example", "i wanna know more", "What else?"];

  for (const message of followUps) {
    it(`treats "${message}" as a continuation of the current subject`, async () => {
      const { queries, dependencies } = harness();
      const history: ConversationTurn[] = [
        { role: "visitor", text: "Do you develop websites?" },
        { role: "assistant", text: "The team builds websites." },
      ];
      const answer = await answerVisitorQuestion(message, dependencies, { history });
      assert.equal(queries.length, 1);
      assert.match(queries[0], /web development|website/i);
      assert.equal(answer.action, "answer_from_knowledge");
    });
  }
});
