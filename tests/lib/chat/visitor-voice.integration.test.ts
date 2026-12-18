import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { companyInfo } from "@/data/site";
import { visitorIsUnsure } from "@/lib/chat/greeting";
import { answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { OUT_OF_SCOPE_REPLY, contactFollowUp } from "@/lib/chat/output";
import { SYSTEM_PROMPT } from "@/lib/chat/prompts";
import { serviceMenuReply } from "@/lib/chat/short-reply";
import type { ConversationTurn } from "@/lib/chat/conversation-context";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const APP_HISTORY: ConversationTurn[] = [
  { role: "visitor", text: "I want an app" },
  {
    role: "assistant",
    text: "We build mobile apps. You can read more at https://codeyourlogic.com/services/mobile-development/.",
  },
];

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
  return {
    question,
    topK: 3,
    namespace: "company-knowledge",
    chunks: [
      chunk(
        "Mobile apps include e-commerce, enterprise mobility, on-demand delivery, social networking, fitness, fintech, education, and IoT companion apps.",
      ),
    ],
  };
}

function stopped(content: string) {
  return {
    content,
    response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
  };
}

describe("a visitor who is stuck", () => {
  for (const message of [
    "I do not know",
    "I don't know",
    "I'm not sure",
    "I'm confused",
    "which one should I pick",
    "can you help me decide",
    "I have no idea",
    "whatever you think",
  ]) {
    it(`offers the team for "${message}" instead of another catalog`, async () => {
      let retrieved = 0;
      let completed = 0;
      const answer = await answerVisitorQuestion(
        message,
        {
          retrieve: async (question) => {
            retrieved += 1;
            return result(question);
          },
          complete: async () => {
            completed += 1;
            return stopped(
              "It seems like you may have some uncertainty about your app idea. We offer e-commerce, delivery, fintech, and education apps.",
            );
          },
        },
        { history: APP_HISTORY },
      );
      assert.equal(visitorIsUnsure(message), true);
      assert.equal(retrieved, 0);
      assert.equal(completed, 0);
      assert.match(answer.reply, /Tell us a little about what you need/);
      assert.equal(answer.reply.includes(companyInfo.email), true);
      assert.equal(answer.reply.includes(companyInfo.phone), true);
      assert.equal(answer.reply.includes(contactFollowUp()), true);
      assert.equal(/e-commerce|fintech|education apps|uncertainty about your app/i.test(answer.reply), false);
      assert.equal(/\bthey\b|\bthem\b/i.test(answer.reply), false);
    });
  }

  it("still answers a CRM request that starts with I don't know", async () => {
    let seen = "";
    const answer = await answerVisitorQuestion("I don't know, I need a CRM", {
      retrieve: async (question) => {
        seen = question;
        return result(question);
      },
      complete: async () => stopped("We build a custom CRM around your sales process."),
    });
    assert.equal(visitorIsUnsure("I don't know, I need a CRM"), false);
    assert.equal(seen, "I don't know, I need a CRM");
    assert.match(answer.reply, /custom CRM/i);
  });

  it("still returns the phone number when the visitor says they do not know it", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion("I do not know your phone number", {
      retrieve: async (question) => {
        retrieved += 1;
        return result(question);
      },
      complete: async () => stopped("unused"),
    });
    assert.equal(retrieved, 0);
    assert.equal(answer.reply, `The phone number is ${companyInfo.phone}.`);
  });

  it("still answers how long a CRM takes when the visitor is also unsure", async () => {
    let seen = "";
    const answer = await answerVisitorQuestion(
      "I'm not sure how long a CRM takes",
      {
        retrieve: async (question) => {
          seen = question;
          return result(question);
        },
        complete: async () =>
          stopped("The time depends on the requirements, modules, integrations, and scope."),
      },
      { history: APP_HISTORY },
    );
    assert.equal(visitorIsUnsure("I'm not sure how long a CRM takes"), false);
    assert.match(seen, /Timeline and duration for a CRM system|I'm not sure how long a CRM takes/);
    assert.match(answer.reply, /depends on the requirements/);
  });
});

describe("a broad request stays short", () => {
  for (const item of [
    {
      message: "I want a website",
      ask: /What should the website do/,
      url: "https://codeyourlogic.com/services/web-development/",
      banned: /Marketing Sites|E-commerce Platforms|Custom Portals|SaaS Applications/,
    },
    {
      message: "I want an app",
      ask: /What should the app do/,
      url: "https://codeyourlogic.com/services/mobile-development/",
      banned: /E-commerce Apps|Enterprise Mobility|On-Demand Delivery|Social Networking|Fintech/,
    },
  ]) {
    it(`answers "${item.message}" in a few lines instead of the catalog`, async () => {
      let retrieved = 0;
      let completed = 0;
      const answer = await answerVisitorQuestion(item.message, {
        retrieve: async (question) => {
          retrieved += 1;
          return result(question);
        },
        complete: async () => {
          completed += 1;
          return stopped("Here are a few types we can build:\n\n- One\n- Two\n- Three\n- Four\n- Five");
        },
      });
      assert.equal(retrieved, 0);
      assert.equal(completed, 0);
      assert.match(answer.reply, item.ask);
      assert.equal(answer.reply.includes(item.url), true);
      assert.equal(item.banned.test(answer.reply), false);
      assert.equal((answer.reply.match(/\n/g) ?? []).length < 3, true);
      assert.match(answer.reply, /\bwe\b/i);
    });
  }

  it("still lists types when the visitor asks for them", async () => {
    let completed = 0;
    const answer = await answerVisitorQuestion("What types of apps do you build?", {
      retrieve: async (question) => result(question),
      complete: async () => {
        completed += 1;
        return stopped("We build e-commerce apps and delivery apps.");
      },
    });
    assert.equal(completed, 1);
    assert.match(answer.reply, /e-commerce apps/i);
  });

  it("still answers a website and an app together", async () => {
    let completed = 0;
    await answerVisitorQuestion("I want a website and an app", {
      retrieve: async (question) => result(question),
      complete: async () => {
        completed += 1;
        return stopped("We can build the website and the app.");
      },
    });
    assert.equal(completed, 1);
  });
});

const SERVICE_CATALOG = [
  "We offer a variety of services. Here's a list of our main offerings:",
  "",
  "Web Development: Build responsive websites.",
  "More info: https://codeyourlogic.com/services/web-development/",
  "",
  "Mobile Development: Create mobile applications.",
  "More info: https://codeyourlogic.com/services/mobile-development/",
  "",
  "WooCommerce and E-commerce: Set up online stores.",
  "More info: https://codeyourlogic.com/services/woocommerce/",
  "",
  "Desktop Application Development: Develop desktop applications.",
  "More info: https://codeyourlogic.com/services/desktop-development/",
  "",
  "Cloud and DevOps: Implement cloud solutions.",
  "More info: https://codeyourlogic.com/services/cloud-devops/",
].join("\n");

describe("a services question stays one short reply", () => {
  for (const message of [
    "What services company provide",
    "What services do you provide?",
    "What do you offer?",
    "Which services do you have?",
  ]) {
    it(`names the services once for "${message}"`, async () => {
      let completed = 0;
      const answer = await answerVisitorQuestion(message, {
        retrieve: async (question) => result(question),
        complete: async () => {
          completed += 1;
          return stopped(SERVICE_CATALOG);
        },
      });
      assert.equal(completed, 1);
      assert.equal(answer.reply, serviceMenuReply());
      assert.equal((answer.reply.match(/\n/g) ?? []).length, 0);
      assert.equal(/Web Development:/.test(answer.reply), false);
      assert.equal(answer.reply.includes(companyInfo.email), true);
      assert.equal(answer.reply.includes(companyInfo.phone), true);
    });
  }

  it("keeps a short services sentence when the model already wrote one", async () => {
    const answer = await answerVisitorQuestion("What services do you provide?", {
      retrieve: async (question) => result(question),
      complete: async () => stopped("We build websites and mobile apps."),
    });
    assert.equal(answer.reply, "We build websites and mobile apps.");
  });

  it("keeps a price answer when the visitor also asks what it will cost", async () => {
    const reply = "The fee for a website is set in a proposal.";
    const answer = await answerVisitorQuestion("What services do you provide and how much will a website cost?", {
      retrieve: async (question) => result(question),
      complete: async () => stopped(reply),
    });
    assert.equal(answer.reply, reply);
  });

  it("turns an app-type catalog into one sentence", async () => {
    const catalog = [
      "We build these apps:",
      "",
      "- **E-commerce:** Online shops.",
      "- **Delivery:** On-demand orders.",
      "- **Fintech:** Payments.",
      "- **Education:** Courses.",
      "- **Fitness:** Workouts.",
    ].join("\n");
    const answer = await answerVisitorQuestion("What types of apps do you build?", {
      retrieve: async (question) => result(question),
      complete: async () => stopped(catalog),
    });
    assert.match(answer.reply, /E-commerce, Delivery, Fintech, Education, and Fitness/);
    assert.equal(/\n- \*\*/.test(answer.reply), false);
  });

  it("keeps a short explanation when the visitor asks to hear more", async () => {
    const reply = "Web development covers the public site and the admin tools behind it. Tell us what the site needs to do.";
    const answer = await answerVisitorQuestion("Tell me more about web development", {
      retrieve: async (question) => result(question),
      complete: async () => stopped(reply),
    });
    assert.equal(answer.reply, reply);
  });

  it("does not turn an explain request into the full service menu", async () => {
    const answer = await answerVisitorQuestion("Please explain your web development service", {
      retrieve: async (question) => result(question),
      complete: async () => stopped(SERVICE_CATALOG),
    });
    assert.equal(answer.reply === serviceMenuReply(), false);
    assert.equal(/\n- /.test(answer.reply), false);
    assert.match(answer.reply, /Web Development/);
    assert.equal(/Build responsive websites/.test(answer.reply), false);
  });
});

describe("the assistant speaks as CodeYourLogic", () => {
  it("tells the model to stay short and to say we, our, and us", () => {
    assert.match(SYSTEM_PROMPT, /two to four sentences/i);
    assert.match(SYSTEM_PROMPT, /Do not list every category from the excerpts/);
    assert.match(SYSTEM_PROMPT, /Use we, our, and us/);
    assert.match(SYSTEM_PROMPT, /Do not call the company they, them, or it/);
    assert.match(SYSTEM_PROMPT, /stuck, unsure, confused, or asking us to choose/i);
  });

  it("answers an unrelated person question as us, not as they", async () => {
    const answer = await answerVisitorQuestion("Who is Manish", {
      retrieve: async (question) => result(question),
      complete: async () => stopped("They are not listed."),
    });
    assert.equal(answer.reply, OUT_OF_SCOPE_REPLY);
    assert.match(answer.reply, /\bwe\b|\bour\b|\bus\b/i);
    assert.equal(/\bits software\b|\bthey\b|\bthem\b/i.test(answer.reply), false);
  });
});
