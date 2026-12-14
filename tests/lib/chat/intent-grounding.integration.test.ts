import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import { companyInfo } from "@/data/site";
import { prepareChatMarkdown } from "@/components/chat/ChatWidget";
import { answerVisitorQuestion, type ChatOrchestratorDependencies } from "@/lib/chat/orchestrate";
import { MISSING_CONTEXT_REPLY, OUT_OF_SCOPE_REPLY, contactFollowUp, normalizeListLayout } from "@/lib/chat/output";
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

function stopped(content: string) {
  return {
    content,
    response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
  };
}

function harness(reply: string, excerpt = "The team builds websites and CRM software.") {
  const queries: string[] = [];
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
    complete: async () => {
      completed += 1;
      return stopped(reply);
    },
  };
  return { queries, get completed() { return completed; }, dependencies };
}

describe("contact intent stays narrow", () => {
  it("returns the approved phone number and skips retrieval", async () => {
    const run = harness("The phone number is unavailable.");
    const answer = await answerVisitorQuestion("What is your phone number?", run.dependencies);
    assert.equal(run.queries.length, 0);
    assert.equal(run.completed, 0);
    assert.equal(answer.reply, `The phone number is ${companyInfo.phone}.`);
  });

  it("returns the approved email and skips retrieval", async () => {
    const run = harness("The email is unavailable.");
    const answer = await answerVisitorQuestion("What is your email?", run.dependencies);
    assert.equal(run.queries.length, 0);
    assert.equal(answer.reply, `The email address is ${companyInfo.email}.`);
  });

  it("returns both contact methods for a general contact request", async () => {
    const run = harness("I don't have that.");
    const answer = await answerVisitorQuestion("How can I contact your team?", run.dependencies);
    assert.equal(run.queries.length, 0);
    assert.equal(answer.reply, contactFollowUp());
  });
});

describe("software explanations and off-topic questions", () => {
  const explanations = [
    "Can you explain SEO?",
    "What is SEO?",
    "Can you explain SSL?",
    "Can you explain responsive design?",
    "Can you explain web hosting?",
    "Can you explain website performance?",
  ];

  for (const question of explanations) {
    it(`explains "${question}" even when no excerpt defines it`, async () => {
      const run = harness("This is a general explanation of the concept.", "");
      const answer = await answerVisitorQuestion(question, run.dependencies);
      assert.equal(run.queries.length, 1);
      assert.equal(run.completed, 1);
      assert.equal(answer.action, "answer_from_knowledge");
      assert.equal(answer.reply, "This is a general explanation of the concept.");
      assert.notEqual(answer.reply, OUT_OF_SCOPE_REPLY);
    });
  }

  it("does not turn an SEO explanation into an unsupported company service", async () => {
    const run = harness("SEO improves how a website is found. CodeYourLogic provides SEO services.", "");
    const answer = await answerVisitorQuestion("Can you explain SEO?", run.dependencies);
    assert.match(answer.reply, /how a website is found/);
    assert.equal(answer.reply.includes("provides SEO"), false);
  });

  it("does not claim the company provides SEO without an excerpt", async () => {
    const run = harness("Yes, CodeYourLogic provides SEO services.", "");
    const answer = await answerVisitorQuestion("Does CodeYourLogic provide SEO services?", run.dependencies);
    assert.equal(run.completed, 0);
    assert.equal(answer.action, "missing_context");
    assert.equal(answer.reply.includes("provides SEO"), false);
  });

  it("keeps an SEO service answer when the excerpt states it", async () => {
    const run = harness("Yes, the team provides SEO as part of website work.", "The team provides SEO for websites.");
    const answer = await answerVisitorQuestion("Does CodeYourLogic provide SEO services?", run.dependencies);
    assert.match(answer.reply, /SEO/);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("does not claim the company uses a technology the excerpt does not name", async () => {
    const run = harness("Yes, we use Flutter.", "The team builds websites.");
    const answer = await answerVisitorQuestion("Do you use Flutter?", run.dependencies);
    assert.equal(answer.reply.includes("we use Flutter"), false);
    assert.equal(answer.action, "missing_context");
  });

  const unrelated = [
    "What is the capital of India?",
    "What is the weather today?",
    "What is the current price of an iPhone?",
    "Who invented the telephone?",
  ];

  for (const question of unrelated) {
    it(`declines "${question}" before retrieval`, async () => {
      const run = harness("Here is the answer.");
      const answer = await answerVisitorQuestion(question, run.dependencies);
      assert.equal(run.queries.length, 0);
      assert.equal(run.completed, 0);
      assert.equal(answer.reply, OUT_OF_SCOPE_REPLY);
    });
  }
});

describe("CRM process grounding", () => {
  it("keeps a typical CRM explanation that does not commit the company", async () => {
    const reply =
      "A typical CRM development project may include requirement gathering, system design, development, testing, and deployment.";
    const run = harness(reply, "");
    const answer = await answerVisitorQuestion("How does CRM development usually work?", run.dependencies);
    assert.equal(run.completed, 1);
    assert.equal(answer.reply, reply);
  });

  it("keeps a company CRM process when the excerpt supports it", async () => {
    const reply = "CodeYourLogic maps the sales process, then designs the CRM workflows before building them.";
    const run = harness(reply, "CodeYourLogic maps the sales process, then designs the CRM workflows before building them.");
    const answer = await answerVisitorQuestion("What process does CodeYourLogic follow for a CRM?", run.dependencies);
    assert.match(answer.reply, /maps the sales process/);
    assert.equal(answer.action, "answer_from_knowledge");
  });

  it("removes an unsupported company CRM process and an unsupported weekly commitment", async () => {
    const run = harness(
      "CodeYourLogic follows this exact process for every CRM project. Development involves weekly demonstrations and a dedicated project manager.",
      "The team builds custom CRM software for sales and operations.",
    );
    const answer = await answerVisitorQuestion("What process does CodeYourLogic follow for a CRM?", run.dependencies);
    assert.equal(answer.reply.includes("every CRM project"), false);
    assert.equal(answer.reply.includes("weekly"), false);
    assert.equal(answer.reply.includes("project manager"), false);
  });

  it("removes an unsupported timeline and guarantee", async () => {
    const run = harness(
      "We deliver the CRM in 3 weeks and we guarantee the result.",
      "The team builds custom CRM software.",
    );
    const answer = await answerVisitorQuestion("How long does a CRM take, and can you guarantee it?", run.dependencies);
    assert.equal(answer.reply.includes("3 weeks"), false);
    assert.equal(answer.reply.includes("guarantee"), false);
    assert.equal(answer.action, "missing_context");
  });

  it("does not treat a company-wide delivery excerpt as a weekly CRM commitment", async () => {
    const run = harness(
      "CRM development involves weekly demonstrations. The company-wide cycle is a separate process.",
      "The company-wide cycle is discovery, design, development, QA, deployment, and maintenance.",
    );
    const answer = await answerVisitorQuestion("How do you develop a CRM?", run.dependencies);
    assert.equal(answer.reply.includes("weekly"), false);
    assert.match(answer.reply, /separate process/);
  });
});

describe("answer list formatting", () => {
  const crammed =
    "A CRM build has three stages. 1. Discovery involves requirements. 2. Design involves planning. 3. Development involves implementation.";

  it("splits a one-paragraph numbered sequence into a Markdown list", () => {
    const laid = normalizeListLayout(crammed);
    assert.match(laid, /three stages\.\n\n1\. Discovery involves requirements\.\n2\. Design involves planning\.\n3\. Development involves implementation\./);
  });

  it("returns that list from the orchestration reply", async () => {
    const run = harness(crammed, "");
    const answer = await answerVisitorQuestion("How does a typical CRM project work?", run.dependencies);
    assert.match(answer.reply, /\n1\. Discovery involves requirements\./);
    assert.match(answer.reply, /\n2\. Design involves planning\./);
    assert.match(answer.reply, /\n3\. Development involves implementation\./);
    assert.equal(answer.reply.includes("1. Discovery involves requirements. 2. Design"), false);
  });

  it("leaves an already valid list, a bullet list, and a heading alone", () => {
    const valid = "## Process\n\n1. Discovery involves requirements.\n2. Design involves planning.\n\n- Sales\n- Inventory";
    assert.equal(normalizeListLayout(valid), valid);
  });

  it("leaves decimals, dates, and numbered references alone", () => {
    const prose = "Version 2.0 costs 1.5 times as much. The date is 10. 12. 2026. See item 1 in the notes and item 2 in the appendix.";
    assert.equal(normalizeListLayout(prose), prose);
  });

  it("keeps separate paragraphs", () => {
    const prose = "A CRM stores customer records.\n\nIt can also track the sales pipeline.";
    assert.equal(normalizeListLayout(prose), prose);
  });
});

const SERVICES_ANSWER = [
  "CodeYourLogic provides a variety of services, including:",
  "",
  "- **Web Development:** High-performance web applications, including e-commerce platforms and custom portals. More details can be found at https://codeyourlogic.com/services/web-development/. - **Mobile Development:** Native and cross-platform apps for iOS and Android, with offerings in e-commerce, fintech, and more. Check out https://codeyourlogic.com/services/mobile-development/ for specifics.",
].join("\n");

function renderedItems(markdown: string): { items: number; html: string } {
  const html = renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkBreaks] }, prepareChatMarkdown(markdown)),
  );
  return { items: html.match(/<li\b/g)?.length ?? 0, html };
}

describe("service list formatting", () => {
  it("puts Web Development and Mobile Development in separate bullets, including the reported services answer", async () => {
    const run = harness(SERVICES_ANSWER, SERVICES_ANSWER);
    const answer = await answerVisitorQuestion("What services do you provide?", run.dependencies);
    assert.match(answer.reply, /\n- \*\*Web Development:\*\*/);
    assert.match(answer.reply, /\n- \*\*Mobile Development:\*\*/);
    assert.equal(answer.reply.includes("development/. - **Mobile Development:**"), false);
    assert.match(answer.reply, /https:\/\/codeyourlogic\.com\/services\/web-development\//);
    assert.match(answer.reply, /https:\/\/codeyourlogic\.com\/services\/mobile-development\//);
    const rendered = renderedItems(answer.reply);
    assert.equal(rendered.items >= 2, true);
    assert.match(rendered.html, /href="https:\/\/codeyourlogic\.com\/services\/web-development\//);
    assert.match(rendered.html, /href="https:\/\/codeyourlogic\.com\/services\/mobile-development\//);
    assert.equal(rendered.html.includes("development/. -"), false);
  });

  it("keeps a model list that is already one service per line", async () => {
    const reply = [
      "CodeYourLogic provides the following services:",
      "",
      "- **Web Development:** Custom portals.",
      "- **Mobile Development:** Native and cross-platform apps.",
      "- **Cloud Solutions:** Hosting and deployment.",
      "",
      "Tell us which one you want to explore.",
    ].join("\n");
    const run = harness(reply, reply);
    const answer = await answerVisitorQuestion("What services do you provide?", run.dependencies);
    assert.equal(answer.reply, reply);
    assert.equal(renderedItems(answer.reply).items, 3);
  });

  it("separates features, technologies, and a closing paragraph", async () => {
    const raw = [
      "A web build can include: - **Catalog:** Product pages. - **Checkout:** Payment flow.",
      "",
      "Technologies include **React:** the interface. **Node:** the API.",
      "",
      "Ask which part you want next.",
    ].join("\n");
    const run = harness(raw, raw);
    const answer = await answerVisitorQuestion("What can a website include?", run.dependencies);
    assert.match(answer.reply, /\n- \*\*Catalog:\*\*/);
    assert.match(answer.reply, /\n- \*\*Checkout:\*\*/);
    assert.match(answer.reply, /\n- \*\*React:\*\*/);
    assert.match(answer.reply, /\n- \*\*Node:\*\*/);
    assert.match(answer.reply, /Ask which part you want next\./);
    assert.equal(renderedItems(answer.reply).items >= 4, true);
  });

  it("keeps headings, sections, and ordinary prose through the final reply", async () => {
    const sections = ["## Web", "", "- Portals", "", "## Mobile", "", "- Apps"].join("\n");
    const prose =
      "We build cross-platform and end-to-end products on-demand, including e-commerce. Version 2.0 costs 1.5 times as much. The date is 10. 12. 2026. See item 1 in the notes and item 2 in the appendix.";
    const sectioned = await answerVisitorQuestion("What services do you provide?", harness(sections, sections).dependencies);
    const plain = await answerVisitorQuestion("What is a website?", harness(prose, prose).dependencies);
    assert.equal(sectioned.reply, sections);
    assert.equal(renderedItems(sectioned.reply).items, 2);
    assert.equal(plain.reply, prose);
  });

  it("splits inline bullets, bullet glyphs, and numbered steps without touching prose", () => {
    const hyphenated = "- Web Development: Portals. - Mobile Development: Apps.";
    const glyphs = "• Web Development: Portals. • Mobile Development: Apps.";
    const steps = "1. Discovery. 2. Design. 3. Development.";
    const prose = "We build cross-platform and end-to-end products on-demand. Version 2.0 costs 1.5 times as much. The date is 10. 12. 2026. See item 1 in the notes and item 2 in the appendix.";
    const sections = "## Web\n\n- Portals\n\n## Mobile\n\n- Apps";
    assert.match(normalizeListLayout(hyphenated), /^- Web Development: Portals\.\n- Mobile Development: Apps\.$/);
    assert.match(normalizeListLayout(glyphs), /^- Web Development: Portals\.\n- Mobile Development: Apps\.$/);
    assert.match(normalizeListLayout(steps), /^1\. Discovery\.\n2\. Design\.\n3\. Development\.$/);
    assert.equal(normalizeListLayout(prose), prose);
    assert.equal(normalizeListLayout(sections), sections);
  });
});

describe("missing company fact stays unavailable", () => {
  it("does not call the model for an exact price when nothing was retrieved", async () => {
    const run = harness("The price is Rs. 80,000.", "");
    const answer = await answerVisitorQuestion("What is your exact hourly development rate?", run.dependencies);
    assert.equal(run.completed, 0);
    assert.equal(answer.reply, MISSING_CONTEXT_REPLY);
  });
});
