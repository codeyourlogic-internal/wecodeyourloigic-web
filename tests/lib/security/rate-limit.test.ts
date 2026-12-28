import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST as postChat } from "@/app/api/chat/route";
import { chatErrorBody } from "@/lib/chat/contract";
import { LEAD_FAILURE, LEAD_SUCCESS } from "@/lib/chat/lead-collection";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { CHAT_SESSION_COOKIE } from "@/lib/chat/session";
import { createMemorySessionStore, setSessionStoreForTests, type MemorySessionStore } from "@/lib/chat/session-store";
import { createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { setChatLeadDeliveryForTests } from "@/lib/leads/submit-chat-lead";
import { createMemoryLeadStore, setLeadStoreForTests, type LeadStore } from "@/lib/leads/store";
import {
  createMemoryRateLimitStore,
  hashRateSubject,
  readRateLimitConfig,
  resetRateLimitForTests,
  setRateLimitConfigForTests,
  setRateLimitNowForTests,
  setRateLimitSecretForTests,
  setRateLimitStoreForTests,
  type MemoryRateLimitStore,
  type RateLimitConfig,
} from "@/lib/security/rate-limit";
import {
  RATE_LIMIT_INDEXES,
  RateLimitOperationError,
  incrementRateCounter,
  rateLimitFailureFields,
} from "@/lib/security/rate-limit-store";

const CHAT = "http://localhost/api/chat/";
const SECRET = "test-rate-limit-secret-value";
const TRUSTED_IP = "203.0.113.10";
const LEAD_SECRET = "test-lead-contact-secret";

const tight: RateLimitConfig = {
  chatIp: { limit: 2, windowMs: 60_000 },
  chatSession: { limit: 2, windowMs: 60_000 },
  leadIp: { limit: 1, windowMs: 3_600_000 },
  leadSession: { limit: 1, windowMs: 3_600_000 },
};

let completeCalls = 0;
let sessions: MemorySessionStore;
let limiter: MemoryRateLimitStore;
let leads: LeadStore;

function chatRequest(ip?: string, cookie?: string) {
  return new Request(CHAT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(ip ? { "x-nf-client-connection-ip": ip } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify({ message: "What services do you provide?" }),
  });
}

beforeEach(() => {
  completeCalls = 0;
  sessions = createMemorySessionStore();
  limiter = createMemoryRateLimitStore();
  leads = createMemoryLeadStore();
  process.env.LEAD_CONTACT_SECRET = LEAD_SECRET;
  setSessionStoreForTests(sessions);
  setConversationStoreForTests(createMemoryConversationStore());
  setLeadStoreForTests(leads);
  setRateLimitSecretForTests(SECRET);
  setRateLimitStoreForTests(limiter);
  setRateLimitConfigForTests(tight);
  setChatDependenciesForTests({
    retrieve: async (question) => ({
      question,
      topK: 3,
      namespace: "company-knowledge",
      chunks: [
        {
          id: "company-knowledge:abc:0",
          text: "The team builds websites.",
          score: 0.4,
          sourceId: "company-knowledge",
          sourceDocument: "knowledge/company-knowledge.docx",
          sourceHash: "abc",
          chunkIndex: 0,
          title: "company-knowledge",
        },
      ],
    }),
    complete: async () => {
      completeCalls += 1;
      return {
        content: "The team builds websites.",
        response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
      };
    },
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

describe("chat rate limit", () => {
  it("allows a request under the limit and answers it", async () => {
    const response = await postChat(chatRequest(TRUSTED_IP));
    assert.equal(response.status, 200);
    assert.equal(completeCalls, 1);
  });

  it("returns RATE_LIMITED and does not call the model or consume a session slot", async () => {
    assert.equal((await postChat(chatRequest(TRUSTED_IP))).status, 200);
    assert.equal((await postChat(chatRequest(TRUSTED_IP))).status, 200);
    const response = await postChat(chatRequest(TRUSTED_IP));
    const body = (await response.json()) as { error?: string };
    assert.equal(response.status, 429);
    assert.equal(body.error, "RATE_LIMITED");
    assert.deepEqual(body, chatErrorBody("RATE_LIMITED"));
    assert.equal(JSON.stringify(body).includes(TRUSTED_IP), false);
    assert.equal(completeCalls, 2);
    assert.equal(sessions.ids().length, 2);
  });

  it("shares the IP counter across session cookies", async () => {
    setRateLimitConfigForTests({
      ...tight,
      chatSession: { limit: 100, windowMs: 60_000 },
    });
    const first = `${CHAT_SESSION_COOKIE}=${randomUUID()}`;
    const second = `${CHAT_SESSION_COOKIE}=${randomUUID()}`;
    const third = `${CHAT_SESSION_COOKIE}=${randomUUID()}`;
    assert.equal((await postChat(chatRequest(TRUSTED_IP, first))).status, 200);
    assert.equal((await postChat(chatRequest(TRUSTED_IP, second))).status, 200);
    const blocked = await postChat(chatRequest(TRUSTED_IP, third));
    assert.equal(blocked.status, 429);
    assert.equal(completeCalls, 2);
  });

  it("does not trust x-forwarded-for when the Netlify header differs", async () => {
    setRateLimitConfigForTests({
      ...tight,
      chatIp: { limit: 1, windowMs: 60_000 },
      chatSession: { limit: 100, windowMs: 60_000 },
    });
    const spoofed = new Request(CHAT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": TRUSTED_IP,
        "x-nf-client-connection-ip": "198.51.100.8",
      },
      body: JSON.stringify({ message: "What services do you provide?" }),
    });
    assert.equal((await postChat(chatRequest(TRUSTED_IP))).status, 200);
    assert.equal((await postChat(spoofed)).status, 200);
  });

  it("puts requests with no trusted IP in one shared bucket", async () => {
    setRateLimitConfigForTests({
      ...tight,
      chatIp: { limit: 1, windowMs: 60_000 },
      chatSession: { limit: 100, windowMs: 60_000 },
    });
    assert.equal((await postChat(chatRequest())).status, 200);
    assert.equal((await postChat(chatRequest())).status, 429);
  });

  it("allows another request after the window expires", async () => {
    let now = 1_000;
    setRateLimitNowForTests(() => now);
    setRateLimitConfigForTests({
      ...tight,
      chatIp: { limit: 1, windowMs: 60_000 },
      chatSession: { limit: 100, windowMs: 60_000 },
    });
    assert.equal((await postChat(chatRequest(TRUSTED_IP))).status, 200);
    assert.equal((await postChat(chatRequest(TRUSTED_IP))).status, 429);
    now = 61_000;
    assert.equal((await postChat(chatRequest(TRUSTED_IP))).status, 200);
  });

  it("fails closed when the limiter store throws and does not call the model", async () => {
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    const failure = Object.assign(new Error("bad auth : Authentication failed. mongodb+srv://user:secret@cluster.example"), {
      name: "MongoServerError",
      code: 8000,
      codeName: "AtlasError",
    });
    setRateLimitStoreForTests({
      async consume() {
        throw new RateLimitOperationError("connection", failure);
      },
    });
    try {
      const response = await postChat(chatRequest(TRUSTED_IP));
      const text = await response.text();
      assert.equal(response.status, 500);
      assert.equal(text.includes("mongodb"), false);
      assert.equal(text.includes("secret"), false);
      assert.equal(completeCalls, 0);
      assert.equal(sessions.ids().length, 0);
      const details = JSON.parse(logged[0] ?? "{}") as {
        operation?: string;
        name?: string;
        code?: string;
        codeName?: string;
        message?: string;
      };
      assert.equal(details.operation, "connection");
      assert.equal(details.name, "MongoServerError");
      assert.equal(details.code, "8000");
      assert.equal(details.codeName, "AtlasError");
      assert.equal(details.message?.includes("secret"), false);
      assert.equal(details.message?.includes("bad auth"), true);
    } finally {
      console.error = original;
    }
  });

  it("fails closed when the IP secret or config is missing", async () => {
    setRateLimitSecretForTests("too-short");
    assert.equal((await postChat(chatRequest(TRUSTED_IP))).status, 500);
    setRateLimitSecretForTests(SECRET);
    setRateLimitConfigForTests(null);
    assert.equal((await postChat(chatRequest(TRUSTED_IP))).status, 500);
    assert.equal(completeCalls, 0);
  });

  it("stores a hash instead of the raw IP", async () => {
    await postChat(chatRequest(TRUSTED_IP));
    const subjects = limiter.subjects().join(" ");
    assert.equal(subjects.includes(TRUSTED_IP), false);
    assert.match(subjects, /chat-ip:[0-9a-f]{64}/);
    assert.equal(hashRateSubject(`chat-ip:${TRUSTED_IP}`, SECRET).includes(TRUSTED_IP), false);
  });

  it("serializes concurrent consumes so they cannot all pass a small limit", async () => {
    const store = createMemoryRateLimitStore();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        store.consume({
          scope: "chat-ip",
          subject: "same-subject",
          limit: 2,
          windowMs: 60_000,
          now: 0,
        }),
      ),
    );
    assert.equal(results.filter((result) => result.allowed).length, 2);
  });

  it("rejects an invalid numeric override and keeps the documented defaults", () => {
    assert.equal(readRateLimitConfig({ CHAT_RATE_LIMIT_IP_MAX: "0" }), null);
    const defaults = readRateLimitConfig({});
    assert.equal(defaults?.chatIp.limit, 30);
    assert.equal(defaults?.chatIp.windowMs, 60_000);
    assert.equal(defaults?.chatSession.limit, 12);
    assert.equal(defaults?.leadIp.limit, 8);
    assert.equal(defaults?.leadIp.windowMs, 3_600_000);
    assert.equal(defaults?.leadSession.limit, 4);
  });
});

describe("rate limit MongoDB commands", () => {
  it("keeps the unique window index and the TTL index", () => {
    assert.equal(RATE_LIMIT_INDEXES[0]?.name, "rate_limits_window");
    assert.equal(RATE_LIMIT_INDEXES[0]?.unique, true);
    assert.deepEqual(RATE_LIMIT_INDEXES[0]?.key, { scope: 1, subject: 1, windowStart: 1 });
    assert.equal(RATE_LIMIT_INDEXES[1]?.name, "rate_limits_ttl");
    assert.equal(RATE_LIMIT_INDEXES[1]?.expireAfterSeconds, 0);
    assert.deepEqual(RATE_LIMIT_INDEXES[1]?.key, { expiresAt: 1 });
  });

  it("increments with one upsert and retries a duplicate insert", async () => {
    const updates: unknown[] = [];
    let attempts = 0;
    const collection = {
      async findOneAndUpdate(filter: unknown, update: unknown, options: unknown) {
        attempts += 1;
        updates.push({ filter, update, options });
        if (attempts === 1) {
          throw Object.assign(new Error("duplicate"), { code: 11000 });
        }
        return { count: 2 };
      },
    };
    const count = await incrementRateCounter(collection, {
      scope: "chat-ip",
      subject: "hashed-subject",
      limit: 30,
      windowMs: 60_000,
      now: 61_000,
    });
    assert.equal(count, 2);
    assert.equal(attempts, 2);
    const first = updates[0] as { update: { $inc: { count: number } }; options: { upsert: boolean } };
    assert.equal(first.update.$inc.count, 1);
    assert.equal(first.options.upsert, true);
  });

  it("records an authentication failure without the connection string", () => {
    const failure = Object.assign(
      new Error("bad auth : Authentication failed. mongodb+srv://user:secret@cluster.example"),
      { name: "MongoServerError", code: 8000, codeName: "AtlasError" },
    );
    const fields = rateLimitFailureFields(new RateLimitOperationError("connection", failure));
    assert.equal(fields.operation, "connection");
    assert.equal(fields.name, "MongoServerError");
    assert.equal(fields.code, "8000");
    assert.equal(fields.codeName, "AtlasError");
    assert.equal(fields.message.includes("secret"), false);
    assert.equal(fields.message.includes("bad auth"), true);
  });
});

describe("lead rate limit", () => {
  it("does not save or deliver a second lead after the IP limit, even with different details", async () => {
    const notices: Array<{ email: string; phone: string }> = [];
    setChatLeadDeliveryForTests(async (input) => {
      notices.push(input);
      return { ok: true };
    });
    setRateLimitConfigForTests({
      ...tight,
      chatIp: { limit: 100, windowMs: 60_000 },
      chatSession: { limit: 100, windowMs: 60_000 },
      leadIp: { limit: 1, windowMs: 3_600_000 },
      leadSession: { limit: 100, windowMs: 3_600_000 },
    });
    const first = await collectChatLead(randomUUID(), "ada@example.com", "9876543210");
    const second = await collectChatLead(randomUUID(), "grace@example.com", "9123456780");
    const firstBody = (await first.json()) as { reply?: string; lead?: { created?: boolean } };
    const secondBody = (await second.json()) as { reply?: string; lead?: { created?: boolean } };
    assert.equal(first.status, 200);
    assert.equal(firstBody.reply, LEAD_SUCCESS);
    assert.equal(firstBody.lead?.created, true);
    assert.equal(second.status, 200);
    assert.equal(secondBody.reply, LEAD_FAILURE);
    assert.equal(secondBody.lead, undefined);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.email, "ada@example.com");
    assert.equal((await leads.list({ limit: 5 })).length, 1);
  });

  it("does not deliver a lead when the lead limiter is unavailable", async () => {
    const notices: string[] = [];
    setChatLeadDeliveryForTests(async () => {
      notices.push("sent");
      return { ok: true };
    });
    setRateLimitConfigForTests({
      ...tight,
      chatIp: { limit: 100, windowMs: 60_000 },
      chatSession: { limit: 100, windowMs: 60_000 },
    });
    setRateLimitStoreForTests({
      async consume(input) {
        if (input.scope === "lead-ip" || input.scope === "lead-session") {
          throw new Error("store down");
        }
        return limiter.consume(input);
      },
    });
    const response = await collectChatLead(randomUUID(), "ada@example.com", "9876543210");
    const body = (await response.json()) as { reply?: string; lead?: { created?: boolean } };
    assert.equal(response.status, 200);
    assert.equal(body.reply, LEAD_FAILURE);
    assert.equal(body.lead, undefined);
    assert.deepEqual(notices, []);
    assert.equal((await leads.list({ limit: 5 })).length, 0);
  });
});

function chatMessage(message: string, sessionId: string) {
  return new Request(CHAT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `${CHAT_SESSION_COOKIE}=${sessionId}`,
      "x-nf-client-connection-ip": TRUSTED_IP,
    },
    body: JSON.stringify({ message }),
  });
}

async function collectChatLead(sessionId: string, email: string, phone: string) {
  const started = await postChat(chatMessage("I want to connect with your team", sessionId));
  assert.equal(started.status, 200);
  return postChat(chatMessage(`${email} ${phone}`, sessionId));
}
