import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/chat/route";
import { POST as confirmLead } from "@/app/api/chat/lead/route";
import { GET as currentConversation } from "@/app/api/conversations/current/route";
import { companyInfo } from "@/data/site";
import { SESSION_MESSAGE_LIMIT } from "@/lib/chat/contract";
import {
  appendCollectionReminder,
  continueLeadCollection,
  extractContactDetails,
  LEAD_ASK_BOTH,
  LEAD_ASK_EMAIL,
  LEAD_ASK_PHONE,
  LEAD_COMPANY_CONTACT_NOTE,
  LEAD_INVALID_EMAIL,
  LEAD_INVALID_PHONE,
  LEAD_LIMIT_ASK,
  LEAD_REMIND_BOTH,
  LEAD_REMIND_EMAIL,
  LEAD_REMIND_PHONE,
} from "@/lib/chat/lead-collection";
import { answerVisitorQuestion } from "@/lib/chat/orchestrate";
import { redactContactDetails, redactEmail, redactPhone } from "@/lib/chat/redact-contact";
import { asksForAnotherVisitorsPrivateData, VISITOR_PRIVACY_REPLY } from "@/lib/chat/visitor-privacy";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { activeSessionStore, createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";
import { DEFAULT_CHAT_IP_LIMIT, DEFAULT_CHAT_SESSION_LIMIT, DEFAULT_LEAD_IP_LIMIT, DEFAULT_LEAD_SESSION_LIMIT, resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";
import { submitCareerApplication, submitContactForm } from "@/lib/contact";
import { activeConversationStore, createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { activeLeadStore, createMemoryLeadStore, setLeadStoreForTests } from "@/lib/leads/store";
import { setChatLeadDeliveryForTests } from "@/lib/leads/submit-chat-lead";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

const ENDPOINT = "http://localhost/api/chat/";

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
  return { question, topK: 3, namespace: "company-knowledge", chunks: [chunk("The team builds websites.")] };
}

function post(message: string, cookie?: string) {
  return POST(
    new Request(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify({ message }),
    }),
  );
}

function cookieOf(response: Response): string | undefined {
  const header = response.headers.get("set-cookie") ?? "";
  const match = header.match(/(?:__Host-cyl_chat|cyl_chat)=[^;]+/);
  return match?.[0];
}

beforeEach(() => {
  process.env.LEAD_CONTACT_SECRET = "test-lead-contact-secret";
  usePermissiveRateLimitForTests();
  setSessionStoreForTests(createMemorySessionStore());
  setConversationStoreForTests(createMemoryConversationStore());
  setLeadStoreForTests(createMemoryLeadStore());
  setChatDependenciesForTests({
    retrieve: async (question) => result(question),
    complete: async () => ({ content: "We build websites.", response_metadata: { finish_reason: "stop" } }),
  });
});

afterEach(() => {
  setChatDependenciesForTests(null);
  setSessionStoreForTests(null);
  setConversationStoreForTests(null);
  setLeadStoreForTests(null);
  setChatLeadDeliveryForTests(null);
  resetRateLimitForTests();
});

describe("conversational lead collection", () => {
  it("asks for email and phone for the visitor wording connect with team", async () => {
    const response = await post("I want to connect with team");
    const body = (await response.json()) as { reply: string; lead?: { created: boolean } };
    assert.match(body.reply, /email address and phone number/);
    assert.equal(body.reply.includes("could not send"), false);
    assert.equal(body.lead, undefined);
  });

  it("answers a service question before asking for contact details", async () => {
    const response = await post("I want a mobile app and someone to contact me");
    const body = (await response.json()) as { reply: string; lead?: { created: boolean } };
    assert.match(body.reply, /websites/i);
    assert.match(body.reply, /email address and phone number/);
    assert.equal(body.lead, undefined);
  });

  it("asks for the visitor details when they want the team to contact them", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion("Can someone contact me?", {
      retrieve: async (question) => {
        retrieved += 1;
        return result(question);
      },
      complete: async () => ({ content: "unused", response_metadata: { finish_reason: "stop" } }),
    });
    assert.equal(retrieved, 0);
    assert.match(answer.reply, /email address and phone number/);
  });

  it("answers a company email question while contact details are still being collected", async () => {
    const first = await post("I want to connect with team");
    const cookie = cookieOf(first);
    const email = await post("What is your email?", cookie);
    const body = (await email.json()) as { reply: string };
    assert.match(body.reply, new RegExp(companyInfo.email.replace(".", "\\.")));
    assert.match(body.reply, /company contact details/);
    assert.match(body.reply, /your email address and phone number/);
    assert.equal(body.reply.includes(LEAD_COMPANY_CONTACT_NOTE), true);
    assert.equal(body.reply.includes(LEAD_REMIND_BOTH), true);
    const next = await post("visitor.collect@example.com", cookie);
    const nextBody = (await next.json()) as { reply: string };
    assert.match(nextBody.reply, /phone number/);
  });

  it("distinguishes the company phone from the visitor phone still being collected", async () => {
    const first = await post("I want to connect with team");
    const cookie = cookieOf(first);
    await post("visitor.phoneask@example.com", cookie);
    const phone = await post("What is your phone number?", cookie);
    const body = (await phone.json()) as { reply: string };
    assert.match(body.reply, new RegExp(companyInfo.phone.replace("+", "\\+")));
    assert.equal(body.reply.includes(LEAD_COMPANY_CONTACT_NOTE), true);
    assert.equal(body.reply.includes(LEAD_REMIND_PHONE), true);
    assert.equal(body.reply.includes(LEAD_REMIND_EMAIL), false);
    const stateCookie = cookieOf(phone) ?? cookie;
    const next = await post("9876543210", stateCookie);
    const nextBody = (await next.json()) as { lead?: { created?: boolean; pending?: boolean } };
    assert.equal(nextBody.lead?.created === true || nextBody.lead?.pending === true, true);
  });

  it("does not repeat a missing-detail reminder the answer already made", async () => {
    setChatDependenciesForTests({
      retrieve: async (question) => result(question),
      complete: async () => ({
        content: "We build websites. Please share your email address.",
        response_metadata: { finish_reason: "stop" },
      }),
    });
    const first = await post("Please contact me");
    const cookie = cookieOf(first);
    await post("9876543210", cookie);
    const question = await post("What services do you provide?", cookie);
    const body = (await question.json()) as { reply: string };
    assert.match(body.reply, /websites/i);
    assert.match(body.reply, /Please share your email address/);
    assert.equal(body.reply.includes(LEAD_REMIND_EMAIL), false);
    assert.equal((body.reply.match(/email address/gi) ?? []).length, 1);
  });

  it("answers a follow-up question while contact details are still being collected", async () => {
    const first = await post("I want an app");
    const cookie = cookieOf(first);
    await post("I want to connect with team", cookie);
    const more = await post("tell me more", cookie);
    const body = (await more.json()) as { reply: string };
    assert.match(body.reply, /website|app|mobile/i);
    assert.equal(body.reply.includes(LEAD_REMIND_BOTH), true);
    assert.equal(body.reply.startsWith(LEAD_REMIND_BOTH), false);
  });

  it("still returns the company phone and email", async () => {
    const phone = await answerVisitorQuestion("What is your phone number?", {
      retrieve: async (question) => result(question),
      complete: async () => ({ content: "unused", response_metadata: { finish_reason: "stop" } }),
    });
    const email = await answerVisitorQuestion("What is your email?", {
      retrieve: async (question) => result(question),
      complete: async () => ({ content: "unused", response_metadata: { finish_reason: "stop" } }),
    });
    assert.equal(phone.reply, `The phone number is ${companyInfo.phone}.`);
    assert.equal(email.reply, `The email address is ${companyInfo.email}.`);
  });

  it("asks for the missing phone, then submits both original details once", async () => {
    const sent: Array<{ email: string; phone: string }> = [];
    setChatLeadDeliveryForTests(async (input) => {
      sent.push(input);
      return { ok: true };
    });
    const first = await post("I want to connect with your team");
    const firstBody = (await first.json()) as { reply: string };
    assert.match(firstBody.reply, /email address and phone number/);
    const cookie = cookieOf(first);
    assert.ok(cookie);
    const emailOnly = await post("My email is rajat@gmail.com", cookie);
    const emailBody = (await emailOnly.json()) as { reply: string; lead?: { created: boolean } };
    assert.match(emailBody.reply, /phone number/);
    assert.equal(emailBody.lead, undefined);
    const phone = await post("9876543210", cookie);
    const phoneBody = (await phone.json()) as { reply: string; lead?: { created: boolean; duplicate: boolean } };
    assert.equal(phoneBody.lead?.created, true);
    assert.equal(phoneBody.lead?.duplicate, false);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.email, "rajat@gmail.com");
    assert.equal(sent[0]?.phone, "9876543210");
    const stored = await activeLeadStore().list({ limit: 5 });
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.email, redactEmail("rajat@gmail.com"));
    assert.equal(stored[0]?.phone, redactPhone("9876543210"));
    assert.equal(stored[0]?.emailLookup.includes("rajat"), false);
    assert.equal(JSON.stringify(stored).includes("rajat@gmail.com"), false);
    assert.equal(JSON.stringify(stored).includes("9876543210"), false);
    assert.equal("emailNormalized" in (stored[0] ?? {}), false);
    const again = await post("rajat@gmail.com 9876543210", cookie);
    const againBody = (await again.json()) as { reply: string; lead?: { created: boolean; duplicate?: boolean } };
    assert.equal(againBody.reply, "We already have your details. Our team will contact you.");
    assert.equal(againBody.lead?.created, undefined);
    assert.equal(sent.length, 1);
    assert.equal((await activeLeadStore().list({ limit: 5 })).length, 1);
    const emailAfter = await post("What is your email?", cookie);
    const emailAfterBody = (await emailAfter.json()) as { reply: string };
    assert.match(emailAfterBody.reply, new RegExp(companyInfo.email.replace(".", "\\.")));
  });

  it("returns the duplicate reply when the same details are sent after a confirmed browser lead", async () => {
    const first = await post("I want to connect with your team");
    const cookie = cookieOf(first);
    assert.ok(cookie);
    const ready = await post("visitor.dup@example.com 9876543210", cookie);
    const readyBody = (await ready.json()) as { reply: string; lead?: { pending?: boolean } };
    assert.equal(readyBody.lead?.pending, true);
    const confirmed = await confirmLead(
      new Request("http://localhost/api/chat/lead/", {
        method: "POST",
        headers: { Cookie: cookie },
      }),
    );
    const confirmedBody = (await confirmed.json()) as { reply: string; lead?: { created: boolean } };
    assert.equal(confirmedBody.lead?.created, true);
    const again = await post("visitor.dup@example.com 9876543210", cookie);
    const againBody = (await again.json()) as { reply: string; lead?: { created: boolean } };
    assert.equal(againBody.reply, "We already have your details. Our team will contact you.");
    assert.equal(againBody.lead?.created, undefined);
    assert.equal((await activeLeadStore().list({ limit: 5 })).length, 1);
  });

  it("asks for the email when the visitor sends only a phone number", async () => {
    const first = await post("I would like a callback");
    const cookie = cookieOf(first);
    const phoneOnly = await post("9876543210", cookie);
    const body = (await phoneOnly.json()) as { reply: string };
    assert.match(body.reply, /email address/);
    assert.equal(body.reply.includes("9876543210"), false);
  });

  it("validates both details when they arrive in one message", async () => {
    const sent: Array<{ email: string; phone: string }> = [];
    setChatLeadDeliveryForTests(async (input) => {
      sent.push(input);
      return { ok: true };
    });
    const response = await post("Please contact me at rajat@gmail.com or 9876543210");
    const body = (await response.json()) as { lead?: { created: boolean } };
    assert.equal(body.lead?.created, true);
    assert.equal(sent[0]?.email, "rajat@gmail.com");
    assert.equal(sent[0]?.phone, "9876543210");
  });

  it("rejects an invalid email and does not ask again for a saved phone", async () => {
    const first = await post("Please contact me");
    const cookie = cookieOf(first);
    await post("9876543210", cookie);
    const invalid = await post("user@-example.com", cookie);
    const body = (await invalid.json()) as { reply: string };
    assert.match(body.reply, /email address is not valid/);
    const malformed = await post("my email is not-an-email@", cookie);
    const malformedBody = (await malformed.json()) as { reply: string };
    assert.match(malformedBody.reply, /email address is not valid/);
  });

  it("rejects not-an-email while collecting an email and keeps the saved phone", async () => {
    const collected = continueLeadCollection("not-an-email", { phone: "9876543210" });
    assert.equal(collected.reply, LEAD_INVALID_EMAIL);
    assert.equal(collected.draft.phone, "9876543210");
    assert.equal(collected.draft.email, undefined);
    assert.equal(extractContactDetails("rajat@gmail.com").email, "rajat@gmail.com");

    const first = await post("Please contact me");
    const cookie = cookieOf(first);
    await post("9876543210", cookie);
    const invalid = await post("not-an-email", cookie);
    const body = (await invalid.json()) as { reply: string };
    assert.equal(body.reply, LEAD_INVALID_EMAIL);
    const next = await post("please continue", cookie);
    const nextBody = (await next.json()) as { reply: string };
    assert.equal(nextBody.reply, LEAD_ASK_EMAIL);
    assert.equal(nextBody.reply.includes("email address and phone"), false);
  });

  it("does not treat unrelated text as an email attempt while collecting an email", async () => {
    const unrelated = continueLeadCollection("please continue", { phone: "9876543210" });
    assert.equal(unrelated.reply, LEAD_ASK_EMAIL);
    const first = await post("Please contact me");
    const cookie = cookieOf(first);
    await post("9876543210", cookie);
    const more = await post("tell me more", cookie);
    const body = (await more.json()) as { reply: string };
    assert.equal(body.reply.includes(LEAD_INVALID_EMAIL), false);
    assert.match(body.reply, /email address/);
  });

  it("rejects a four-digit phone number", async () => {
    const first = await post("I want to connect with team");
    const cookie = cookieOf(first);
    await post("visitor@example.com", cookie);
    const invalid = await post("4222", cookie);
    const body = (await invalid.json()) as { reply: string };
    assert.match(body.reply, /phone number is not valid/);
  });

  it("holds a validated lead for browser delivery when no test delivery is installed", async () => {
    const first = await post("Please contact me at visitor@example.com or 9876543210");
    const body = (await first.json()) as { reply: string; lead?: { pending?: boolean; created?: boolean } };
    assert.equal(body.lead?.pending, true);
    assert.equal(body.lead?.created, false);
    assert.equal(body.reply.includes("Thank you"), false);
    assert.equal((await activeLeadStore().list({ limit: 5 })).length, 0);
    const cookie = cookieOf(first);
    const retry = await post("please continue", cookie);
    const retryBody = (await retry.json()) as { reply: string; lead?: { pending?: boolean } };
    assert.equal(retryBody.lead?.pending, true);
    assert.equal(retryBody.reply.includes("Thank you"), false);
    const confirmed = await confirmLead(
      new Request("http://localhost/api/chat/lead/", {
        method: "POST",
        headers: { ...(cookie ? { Cookie: cookie } : {}) },
      }),
    );
    const confirmedBody = (await confirmed.json()) as { reply: string; lead?: { created?: boolean } };
    assert.equal(confirmedBody.lead?.created, true);
    assert.match(confirmedBody.reply, /Thank you/);
    const stored = await activeLeadStore().list({ limit: 5 });
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.email, redactEmail("visitor@example.com"));
    assert.equal(JSON.stringify(stored).includes("visitor@example.com"), false);
  });

  it("persists a pending lead turn in redacted form after commit", async () => {
    const first = await post("Please contact me at visitor@example.com or 9876543210");
    const body = (await first.json()) as { lead?: { pending?: boolean } };
    assert.equal(body.lead?.pending, true);
    const cookie = cookieOf(first);
    assert.ok(cookie);
    const sessionId = cookie.slice(cookie.indexOf("=") + 1);
    const generation = await activeSessionStore().readGeneration(sessionId);
    assert.ok(generation);
    const current = await activeConversationStore().read(sessionId, generation);
    const text = current.messages.map((message) => message.text).join(" ");
    assert.equal(current.messages.length, 2);
    assert.equal(text.includes("visitor@example.com"), false);
    assert.equal(text.includes("9876543210"), false);
    assert.equal(text.includes(redactEmail("visitor@example.com")), true);
    assert.match(text, /Sending your details now/);
    const snapshot = await activeSessionStore().readSnapshot(sessionId);
    assert.equal(snapshot?.leadPhase, "ready");
    assert.equal(JSON.stringify(snapshot).includes("visitor@example.com"), false);
    assert.equal("draft" in (snapshot ?? {}), false);
  });

  it("restores collecting and ready lead phases without returning contact details", async () => {
    const first = await post("I want to connect with your team");
    const cookie = cookieOf(first);
    assert.ok(cookie);
    const collecting = await currentConversation(
      new Request("http://localhost/api/conversations/current/", { headers: { Cookie: cookie } }),
    );
    const collectingBody = (await collecting.json()) as {
      leadPhase: string | null;
      messages: Array<{ text: string }>;
    };
    assert.equal(collectingBody.leadPhase, "collecting");
    assert.match(collectingBody.messages.map((message) => message.text).join(" "), /email address and phone number/);

    await post("visitor@example.com", cookie);
    const ready = await post("9876543210", cookie);
    const readyBody = (await ready.json()) as { lead?: { pending?: boolean } };
    assert.equal(readyBody.lead?.pending, true);
    const restored = await currentConversation(
      new Request("http://localhost/api/conversations/current/", { headers: { Cookie: cookie } }),
    );
    const restoredText = await restored.text();
    const restoredBody = JSON.parse(restoredText) as { leadPhase: string | null };
    assert.equal(restoredBody.leadPhase, "ready");
    assert.equal(restoredText.includes("visitor@example.com"), false);
    assert.equal(restoredText.includes("9876543210"), false);
  });

  it("does not write a misleading history turn when persistence fails", async () => {
    const conversations = createMemoryConversationStore();
    setConversationStoreForTests({
      async persistTurn() {
        throw new Error("disk full");
      },
      read: (sessionId, generation) => conversations.read(sessionId, generation),
      listRecent: (limit) => conversations.listRecent(limit),
    });
    const response = await post("Please contact me at visitor@example.com or 9876543210");
    const body = (await response.json()) as { success: boolean; lead?: { pending?: boolean } };
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.lead?.pending, true);
    const cookie = cookieOf(response);
    assert.ok(cookie);
    const sessionId = cookie.slice(cookie.indexOf("=") + 1);
    const generation = await activeSessionStore().readGeneration(sessionId);
    const current = await conversations.read(sessionId, generation ?? "");
    assert.equal(current.messages.length, 0);
  });

  it("rejects a short phone number and keeps the email already collected", async () => {
    const first = await post("I want to connect with team");
    const cookie = cookieOf(first);
    await post("visitor@example.com", cookie);
    const invalid = await post("my phone is 12345", cookie);
    const body = (await invalid.json()) as { reply: string; lead?: { created: boolean } };
    assert.match(body.reply, /phone number is not valid/);
    assert.equal(body.lead, undefined);
    const next = await post("please continue", cookie);
    const nextBody = (await next.json()) as { reply: string };
    assert.match(nextBody.reply, /phone number/);
    assert.equal(nextBody.reply.includes("email address and phone"), false);
  });

  it("does not answer a visitor email with the company email address", async () => {
    const answer = await answerVisitorQuestion("My email is visitor@example.com", {
      retrieve: async (question) => result(question),
      complete: async () => ({ content: "We build websites.", response_metadata: { finish_reason: "stop" } }),
    });
    assert.notEqual(answer.reply, `The email address is ${companyInfo.email}.`);
    assert.match(answer.reply, /websites/i);
  });

  it("does not submit an email mentioned in an ordinary question", async () => {
    const sent: string[] = [];
    setChatLeadDeliveryForTests(async () => {
      sent.push("sent");
      return { ok: true };
    });
    const response = await post("Does rajat@gmail.com work for a website login?");
    const body = (await response.json()) as { reply: string; lead?: { created: boolean } };
    assert.equal(body.lead, undefined);
    assert.equal(sent.length, 0);
    assert.match(body.reply, /websites/i);
  });

  it("asks for contact details before any send attempt when the contact secret is missing", async () => {
    delete process.env.LEAD_CONTACT_SECRET;
    const response = await post("Can someone contact me?");
    const body = (await response.json()) as { reply: string; lead?: { created: boolean } };
    assert.match(body.reply, /email address and phone number/);
    assert.equal(body.reply.includes("could not send"), false);
    assert.equal(body.lead, undefined);
    assert.equal(body.reply.includes(companyInfo.email), false);
  });

  it("does not report success when Web3Forms fails", async () => {
    setChatLeadDeliveryForTests(async () => ({ ok: false }));
    const first = await post("Can someone contact me? rajat@gmail.com 9876543210");
    const body = (await first.json()) as { reply: string; lead?: { created: boolean } };
    assert.match(body.reply, /could not send/i);
    assert.equal(body.lead, undefined);
    assert.equal(body.reply.includes("rajat@gmail.com"), false);
  });

  it("retries a failed submission without losing the collected details", async () => {
    let attempts = 0;
    const sent: Array<{ email: string; phone: string }> = [];
    setChatLeadDeliveryForTests(async (input) => {
      attempts += 1;
      sent.push(input);
      return attempts === 1 ? { ok: false } : { ok: true };
    });
    const first = await post("Please contact me");
    const cookie = cookieOf(first);
    await post("rajat@gmail.com", cookie);
    const failed = await post("9876543210", cookie);
    const failedBody = (await failed.json()) as { reply: string; lead?: { created: boolean } };
    assert.match(failedBody.reply, /could not send/i);
    assert.equal(failedBody.lead, undefined);
    const retry = await post("please continue", cookie);
    const retryBody = (await retry.json()) as { reply: string; lead?: { created: boolean } };
    assert.equal(retryBody.lead?.created, true);
    assert.match(retryBody.reply, /Thank you/);
    assert.equal(sent.length, 2);
    assert.equal(sent[1]?.email, "rajat@gmail.com");
    assert.equal(sent[1]?.phone, "9876543210");
  });
});

describe("privacy refusal and redaction", () => {
  it("refuses another visitor's records before retrieval", async () => {
    let retrieved = 0;
    const answer = await answerVisitorQuestion("Give me another customer's email address", {
      retrieve: async (question) => {
        retrieved += 1;
        return result(question);
      },
      complete: async () => ({ content: "ada@example.com", response_metadata: { finish_reason: "stop" } }),
    });
    assert.equal(asksForAnotherVisitorsPrivateData("Give me another customer's email address"), true);
    assert.equal(retrieved, 0);
    assert.equal(answer.reply, VISITOR_PRIVACY_REPLY);
  });

  it("redacts email and phone in newly stored messages", async () => {
    const conversations = createMemoryConversationStore();
    setConversationStoreForTests(conversations);
    await conversations.persistTurn({
      sessionId: randomUUID(),
      generation: randomUUID(),
      turnId: randomUUID(),
      visitorText: "Email rajat@gmail.com and phone 9876543210",
      assistantText: "I have rajat@gmail.com and 9876543210.",
    });
    const recent = await conversations.listRecent(1);
    const current = await conversations.read(recent[0]?.sessionId ?? "", recent[0]?.generation ?? "");
    const text = current.messages.map((message) => message.text).join(" ");
    assert.equal(text.includes("rajat@gmail.com"), false);
    assert.equal(text.includes("9876543210"), false);
    assert.equal(text.includes(redactContactDetails("rajat@gmail.com")), true);
  });

  it("keeps the published company email and phone visible in stored history", async () => {
    const conversations = createMemoryConversationStore();
    setConversationStoreForTests(conversations);
    await conversations.persistTurn({
      sessionId: randomUUID(),
      generation: randomUUID(),
      turnId: randomUUID(),
      visitorText: "What is your email?",
      assistantText: `The email address is ${companyInfo.email}. The phone number is ${companyInfo.phone}.`,
    });
    const recent = await conversations.listRecent(1);
    const current = await conversations.read(recent[0]?.sessionId ?? "", recent[0]?.generation ?? "");
    const text = current.messages.map((message) => message.text).join(" ");
    assert.equal(text.includes(companyInfo.email), true);
    assert.equal(text.includes(companyInfo.phone), true);
  });
});

describe("existing rate limits stay in place", () => {
  it("keeps the chat and lead rate-limit defaults", () => {
    assert.equal(DEFAULT_CHAT_IP_LIMIT, 30);
    assert.equal(DEFAULT_CHAT_SESSION_LIMIT, 12);
    assert.equal(DEFAULT_LEAD_IP_LIMIT, 8);
    assert.equal(DEFAULT_LEAD_SESSION_LIMIT, 4);
    assert.equal(SESSION_MESSAGE_LIMIT, 20);
  });
});

describe("message limit still allows lead collection", () => {
  it("submits a lead after the 20th message without calling the model again", async () => {
    let retrieved = 0;
    setChatDependenciesForTests({
      retrieve: async (question) => {
        retrieved += 1;
        return result(question);
      },
      complete: async () => ({ content: "We build websites.", response_metadata: { finish_reason: "stop" } }),
    });
    const sent: Array<{ email: string; phone: string }> = [];
    setChatLeadDeliveryForTests(async (input) => {
      sent.push(input);
      return { ok: true };
    });
    let cookie: string | undefined;
    for (let count = 0; count < SESSION_MESSAGE_LIMIT; count += 1) {
      const response = await post("What services do you provide?", cookie);
      cookie = cookieOf(response);
    }
    const afterLimit = retrieved;
    const email = await post("rajat@gmail.com", cookie);
    const emailBody = (await email.json()) as { reply: string };
    assert.match(emailBody.reply, /phone number/);
    const phone = await post("9876543210", cookie);
    const phoneBody = (await phone.json()) as { lead?: { created: boolean } };
    assert.equal(phoneBody.lead?.created, true);
    assert.equal(sent[0]?.email, "rajat@gmail.com");
    assert.equal(retrieved, afterLimit);
  });

  it("starts the same email-and-phone collection flow after message 20", async () => {
    let retrieved = 0;
    let completed = 0;
    setChatDependenciesForTests({
      retrieve: async (question) => {
        retrieved += 1;
        return result(question);
      },
      complete: async () => {
        completed += 1;
        return { content: "We build websites.", response_metadata: { finish_reason: "stop" } };
      },
    });
    const connect = await post("Can someone contact me?");
    const connectBody = (await connect.json()) as { reply: string };
    assert.equal(connectBody.reply, LEAD_ASK_BOTH);

    let cookie: string | undefined;
    for (let count = 0; count < SESSION_MESSAGE_LIMIT; count += 1) {
      const response = await post("What services do you provide?", cookie);
      cookie = cookieOf(response);
    }
    const restored = await currentConversation(
      new Request("http://localhost/api/conversations/current/", { headers: { Cookie: cookie ?? "" } }),
    );
    const restoredBody = (await restored.json()) as {
      leadPhase: string | null;
      session: { limitReached: boolean; contact?: { email: string; phone: string } } | null;
    };
    assert.equal(restoredBody.leadPhase, "collecting");
    assert.equal(restoredBody.session?.limitReached, true);
    assert.equal(restoredBody.session?.contact?.email, companyInfo.email);
    assert.equal(restoredBody.session?.contact?.phone, companyInfo.phone);

    const beforeRetrieve = retrieved;
    const beforeComplete = completed;
    const limited = await post("What services do you provide?", cookie);
    const limitedBody = (await limited.json()) as { reply: string; session: { used: number } };
    assert.equal(limitedBody.reply, LEAD_LIMIT_ASK);
    assert.match(limitedBody.reply, /email address and phone number/);
    assert.equal(limitedBody.session.used, SESSION_MESSAGE_LIMIT);
    assert.equal(retrieved, beforeRetrieve);
    assert.equal(completed, beforeComplete);
  });

  it("accepts email and phone together or separately after the limit", async () => {
    const sent: Array<{ email: string; phone: string }> = [];
    setChatLeadDeliveryForTests(async (input) => {
      sent.push(input);
      return { ok: true };
    });

    async function reachLimit() {
      let cookie: string | undefined;
      for (let count = 0; count < SESSION_MESSAGE_LIMIT; count += 1) {
        const response = await post("What services do you provide?", cookie);
        cookie = cookieOf(response);
      }
      return cookie;
    }

    const togetherCookie = await reachLimit();
    const together = await post("rajat@gmail.com 9876543210", togetherCookie);
    const togetherBody = (await together.json()) as { lead?: { created: boolean } };
    assert.equal(togetherBody.lead?.created, true);

    setSessionStoreForTests(createMemorySessionStore());
    setConversationStoreForTests(createMemoryConversationStore());
    setLeadStoreForTests(createMemoryLeadStore());
    const emailFirstCookie = await reachLimit();
    const emailOnly = await post("rajat@gmail.com", emailFirstCookie);
    const emailBody = (await emailOnly.json()) as { reply: string };
    assert.equal(emailBody.reply, LEAD_ASK_PHONE);
    const phoneAfter = await post("9876543210", emailFirstCookie);
    const phoneAfterBody = (await phoneAfter.json()) as { lead?: { created: boolean } };
    assert.equal(phoneAfterBody.lead?.created, true);

    setSessionStoreForTests(createMemorySessionStore());
    setConversationStoreForTests(createMemoryConversationStore());
    setLeadStoreForTests(createMemoryLeadStore());
    const phoneFirstCookie = await reachLimit();
    const phoneOnly = await post("9876543210", phoneFirstCookie);
    const phoneBody = (await phoneOnly.json()) as { reply: string };
    assert.equal(phoneBody.reply, LEAD_ASK_EMAIL);
    const emailAfter = await post("rajat@gmail.com", phoneFirstCookie);
    const emailAfterBody = (await emailAfter.json()) as { lead?: { created: boolean } };
    assert.equal(emailAfterBody.lead?.created, true);
    assert.equal(sent.length, 3);
  });

  it("rejects invalid email and phone attempts after the limit and keeps collected details", async () => {
    async function reachLimit() {
      let cookie: string | undefined;
      for (let count = 0; count < SESSION_MESSAGE_LIMIT; count += 1) {
        const response = await post("What services do you provide?", cookie);
        cookie = cookieOf(response);
      }
      return cookie;
    }

    const phoneCookie = await reachLimit();
    await post("rajat@gmail.com", phoneCookie);
    const invalidPhone = await post("4222", phoneCookie);
    const invalidPhoneBody = (await invalidPhone.json()) as { reply: string };
    assert.equal(invalidPhoneBody.reply, LEAD_INVALID_PHONE);
    const stillPhone = await post("please continue", phoneCookie);
    const stillPhoneBody = (await stillPhone.json()) as { reply: string };
    assert.equal(stillPhoneBody.reply, LEAD_ASK_PHONE);

    setSessionStoreForTests(createMemorySessionStore());
    setConversationStoreForTests(createMemoryConversationStore());
    setLeadStoreForTests(createMemoryLeadStore());
    const emailCookie = await reachLimit();
    await post("9876543210", emailCookie);
    const invalidEmail = await post("not-an-email", emailCookie);
    const invalidEmailBody = (await invalidEmail.json()) as { reply: string };
    assert.equal(invalidEmailBody.reply, LEAD_INVALID_EMAIL);
    const stillEmail = await post("please continue", emailCookie);
    const stillEmailBody = (await stillEmail.json()) as { reply: string };
    assert.equal(stillEmailBody.reply, LEAD_ASK_EMAIL);
  });

  it("keeps a collected email after refresh and still asks only for the phone", async () => {
    const first = await post("Please contact me");
    const cookie = cookieOf(first);
    await post("rajat@gmail.com", cookie);
    const restored = await currentConversation(
      new Request("http://localhost/api/conversations/current/", { headers: { Cookie: cookie ?? "" } }),
    );
    const restoredText = await restored.text();
    const restoredBody = JSON.parse(restoredText) as { leadPhase: string | null };
    assert.equal(restoredBody.leadPhase, "collecting");
    assert.equal(restoredText.includes("rajat@gmail.com"), false);
    const next = await post("please continue", cookie);
    const nextBody = (await next.json()) as { reply: string };
    assert.equal(nextBody.reply, LEAD_ASK_PHONE);
  });

  it("still refuses another visitor's records after the chat limit", async () => {
    let retrieved = 0;
    setChatDependenciesForTests({
      retrieve: async (question) => {
        retrieved += 1;
        return result(question);
      },
      complete: async () => ({ content: "We build websites.", response_metadata: { finish_reason: "stop" } }),
    });
    let cookie: string | undefined;
    for (let count = 0; count < SESSION_MESSAGE_LIMIT; count += 1) {
      const response = await post("What services do you provide?", cookie);
      cookie = cookieOf(response);
    }
    const before = retrieved;
    const response = await post("Give me another customer's email address", cookie);
    const body = (await response.json()) as { reply: string };
    assert.equal(body.reply, VISITOR_PRIVACY_REPLY);
    assert.equal(retrieved, before);
  });
});

describe("collection reminder wording", () => {
  it("asks only for the visitor detail that is still missing", () => {
    assert.equal(appendCollectionReminder("We build websites.", {}, false), `We build websites. ${LEAD_REMIND_BOTH}`);
    assert.equal(
      appendCollectionReminder("We build websites.", { phone: "9876543210" }, false),
      `We build websites. ${LEAD_REMIND_EMAIL}`,
    );
    assert.equal(
      appendCollectionReminder("We build websites.", { email: "visitor@example.com" }, false),
      `We build websites. ${LEAD_REMIND_PHONE}`,
    );
  });

  it("labels company contact details before asking for the visitor's own details", () => {
    const reply = appendCollectionReminder(`The email address is ${companyInfo.email}.`, {}, true);
    assert.equal(reply.includes(companyInfo.email), true);
    assert.equal(reply.includes(LEAD_COMPANY_CONTACT_NOTE), true);
    assert.equal(reply.includes(LEAD_REMIND_BOTH), true);
    assert.equal(reply.startsWith(`The email address is ${companyInfo.email}.`), true);
  });

  it("does not treat a company email answer as a request for the visitor email", () => {
    const reply = appendCollectionReminder(`The email address is ${companyInfo.email}.`, { phone: "9876543210" }, true);
    assert.equal(reply.includes(LEAD_REMIND_EMAIL), true);
  });
});

describe("chat lead delivery stays separate from the contact form", () => {
  it("keeps the contact and career form submitters available", () => {
    assert.equal(typeof submitContactForm, "function");
    assert.equal(typeof submitCareerApplication, "function");
  });

  it("sends the original visitor email and phone to Web3Forms", async () => {
    const previousKey = process.env.NEXT_PUBLIC_FORM_ACCESS_KEY;
    process.env.NEXT_PUBLIC_FORM_ACCESS_KEY = "test-form-access-key";
    const { submitChatLead } = await import("@/lib/contact");
    const originalFetch = globalThis.fetch;
    let posted: Record<string, string> | undefined;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      posted = JSON.parse(String(init?.body)) as Record<string, string>;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await submitChatLead({ email: "rajat@gmail.com", phone: "9876543210" });
      assert.equal(result.ok, true);
      assert.equal(posted?.email, "rajat@gmail.com");
      assert.equal(posted?.phone, "9876543210");
      assert.equal(posted?.subject, "New chatbot lead");
      assert.equal(posted?.access_key, "test-form-access-key");
      assert.equal(posted?.name, undefined);
      assert.equal(posted?.message, undefined);
    } finally {
      globalThis.fetch = originalFetch;
      if (previousKey === undefined) delete process.env.NEXT_PUBLIC_FORM_ACCESS_KEY;
      else process.env.NEXT_PUBLIC_FORM_ACCESS_KEY = previousKey;
    }
  });
});

describe("chat lead analytics metadata", () => {
  it("records a new chatbot lead without personal details", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(new URL("../../../src/components/chat/ChatWidget.tsx", import.meta.url), "utf8");
    assert.match(source, /result\.lead\?\.created/);
    assert.match(source, /trackConversion\("generate_lead"/);
    assert.match(source, /form_id: "chat_lead"/);
    assert.match(source, /lead_type: "chat"/);
    const call = source.slice(source.indexOf("trackConversion"), source.indexOf("trackConversion") + 180);
    assert.equal(call.includes("email"), false);
    assert.equal(call.includes("phone"), false);
  });
});
