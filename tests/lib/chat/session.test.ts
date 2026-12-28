import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/chat/route";
import { companyInfo } from "@/data/site";
import { chatErrorBody, CONTACT_PATH, SESSION_MESSAGE_LIMIT } from "@/lib/chat/contract";
import { createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { CHAT_SESSION_COOKIE, CHAT_SESSION_COOKIE_DEV, sessionCookieHeader } from "@/lib/chat/session";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";
import {
  createMemorySessionStore,
  retryOnDuplicateKey,
  SESSION_IDLE_MS,
  SessionStoreError,
  setSessionStoreForTests,
  type MemorySessionStore,
} from "@/lib/chat/session-store";

/**
 * These tests use an in-memory store that applies one update at a time per
 * session id. That models a single-document lock. It does not prove how
 * MongoDB Atlas interleaves the same updates.
 */

const ENDPOINT = "http://localhost/api/chat/";
const ANSWER = "Normal answer.";
const SECRET = "SECRET_PROVIDER_BODY sk-live";

let store: MemorySessionStore;
let retrieveCalls = 0;
let completeCalls = 0;

function post(message: string, cookie?: string) {
  return POST(
    new Request(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify({ message }),
    }),
  );
}

function cookieHeader(response: Response): string {
  if (typeof response.headers.getSetCookie === "function") {
    const values = response.headers.getSetCookie();
    if (values.length > 0) return values.join("\n");
  }
  return response.headers.get("set-cookie") ?? "";
}

function cookiePair(response: Response): string {
  const header = cookieHeader(response);
  const pair = header.split(";")[0]?.trim() ?? "";
  assert.match(pair, new RegExp(`^(?:${CHAT_SESSION_COOKIE}|${CHAT_SESSION_COOKIE_DEV})=[0-9a-f-]{36}$`, "i"));
  return pair;
}

function sessionIdFromPair(pair: string): string {
  return pair.slice(pair.indexOf("=") + 1);
}

beforeEach(() => {
  process.env.LEAD_CONTACT_SECRET = "test-lead-contact-secret";
  retrieveCalls = 0;
  completeCalls = 0;
  usePermissiveRateLimitForTests();
  store = createMemorySessionStore();
  setSessionStoreForTests(store);
  setConversationStoreForTests(createMemoryConversationStore());
  setChatDependenciesForTests({
    retrieve: async (question) => {
      retrieveCalls += 1;
      return {
        question,
        topK: 3,
        namespace: "company-knowledge",
        chunks: [
          {
            id: "company-knowledge:abc:0",
            text: "Example excerpt.",
            score: 0.4,
            sourceId: "company-knowledge",
            sourceDocument: "knowledge/company-knowledge.docx",
            sourceHash: "abc",
            chunkIndex: 0,
            title: "company-knowledge",
          },
        ],
      };
    },
    complete: async () => {
      completeCalls += 1;
      return {
        content: ANSWER,
        response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
      };
    },
  });
});

afterEach(() => {
  setChatDependenciesForTests(null);
  setSessionStoreForTests(null);
  setConversationStoreForTests(null);
  resetRateLimitForTests();
});

describe("chat session store", () => {
  it("creates the first session at one accepted message", async () => {
    const id = randomUUID();
    const reserved = await store.reserve(id);
    assert.equal(reserved.accepted, true);
    assert.equal(reserved.used, 1);
    assert.equal(store.snapshot(id)?.generation, reserved.generation);
    assert.equal(store.snapshot(id)?.holds.length, 1);
  });

  it("accepts messages 1 through 29 and keeps the same generation", async () => {
    const id = randomUUID();
    let generation = "";
    for (let count = 1; count < SESSION_MESSAGE_LIMIT; count += 1) {
      const reserved = await store.reserve(id);
      assert.equal(reserved.accepted, true);
      assert.equal(reserved.used, count);
      if (count === 1) generation = reserved.generation;
      assert.equal(reserved.generation, generation);
      assert.equal(await store.commit(reserved), true);
    }
    assert.equal(store.snapshot(id)?.used, SESSION_MESSAGE_LIMIT - 1);
    assert.equal(store.snapshot(id)?.holds.length, 0);
  });

  it("accepts message 30 and rejects message 31 without adding another hold", async () => {
    const id = randomUUID();
    for (let count = 0; count < SESSION_MESSAGE_LIMIT - 1; count += 1) {
      const reserved = await store.reserve(id);
      assert.equal(await store.commit(reserved), true);
    }
    const thirtieth = await store.reserve(id);
    assert.equal(thirtieth.accepted, true);
    assert.equal(thirtieth.used, SESSION_MESSAGE_LIMIT);
    assert.equal(await store.commit(thirtieth), true);
    const rejected = await store.reserve(id);
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.used, SESSION_MESSAGE_LIMIT);
    assert.equal(store.snapshot(id)?.holds.some((hold) => hold.token === rejected.token), false);
  });

  it("commits a reservation without decrementing the counter", async () => {
    const id = randomUUID();
    const reserved = await store.reserve(id);
    assert.equal(await store.commit(reserved), true);
    assert.equal(store.snapshot(id)?.used, 1);
    assert.equal(store.snapshot(id)?.holds.length, 0);
    assert.equal(await store.commit(reserved), false);
    assert.equal(store.snapshot(id)?.used, 1);
  });

  it("rolls back one reservation and ignores a duplicate rollback", async () => {
    const id = randomUUID();
    const reserved = await store.reserve(id);
    assert.equal(await store.rollback(reserved), true);
    assert.equal(store.snapshot(id)?.used, 0);
    assert.equal(store.snapshot(id)?.holds.length, 0);
    assert.equal(await store.rollback(reserved), false);
    assert.equal(store.snapshot(id)?.used, 0);
  });

  it("does not let one rollback remove another request's reservation", async () => {
    const id = randomUUID();
    const first = await store.reserve(id);
    const second = await store.reserve(id);
    assert.equal(await store.rollback(first), true);
    const snapshot = store.snapshot(id);
    assert.equal(snapshot?.used, 1);
    assert.deepEqual(
      snapshot?.holds.map((hold) => hold.token),
      [second.token],
    );
    assert.equal(await store.rollback(first), false);
    assert.equal(store.snapshot(id)?.used, 1);
  });

  it("ignores a rollback after the session generation changes", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const timed = createMemorySessionStore({ now: () => new Date(now) });
    const id = randomUUID();
    const first = await timed.reserve(id);
    now += SESSION_IDLE_MS;
    const second = await timed.reserve(id);
    assert.equal(second.accepted, true);
    assert.equal(second.used, 1);
    assert.notEqual(second.generation, first.generation);
    assert.equal(await timed.rollback(first), false);
    assert.equal(timed.snapshot(id)?.used, 1);
    assert.deepEqual(
      timed.snapshot(id)?.holds.map((hold) => hold.token),
      [second.token],
    );
  });

  it("serializes the first two creates for one new session id", async () => {
    const id = randomUUID();
    const [first, second] = await Promise.all([store.reserve(id), store.reserve(id)]);
    assert.equal(first.accepted, true);
    assert.equal(second.accepted, true);
    assert.equal(store.snapshot(id)?.used, 2);
    assert.equal(store.snapshot(id)?.holds.length, 2);
  });

  it("accepts exactly one of two reservations at the 30-message boundary", async () => {
    const id = randomUUID();
    for (let count = 0; count < SESSION_MESSAGE_LIMIT - 1; count += 1) {
      const reserved = await store.reserve(id);
      assert.equal(await store.commit(reserved), true);
    }
    const [first, second] = await Promise.all([store.reserve(id), store.reserve(id)]);
    const accepted = [first, second].filter((item) => item.accepted);
    assert.equal(accepted.length, 1);
    assert.equal(store.snapshot(id)?.used, SESSION_MESSAGE_LIMIT);
    assert.equal(store.snapshot(id)?.holds.length, 1);
  });

  it("retries a duplicate-key upsert once and then fails closed", async () => {
    let calls = 0;
    const value = await retryOnDuplicateKey(async () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error("duplicate") as Error & { code: number };
        error.code = 11000;
        throw error;
      }
      return "reserved";
    });
    assert.equal(value, "reserved");
    assert.equal(calls, 2);

    await assert.rejects(
      retryOnDuplicateKey(async () => {
        const error = new Error("duplicate") as Error & { code: number };
        error.code = 11000;
        throw error;
      }),
    );
  });
});

describe("POST /api/chat session limit", () => {
  it("sets a secure session cookie when the first message is accepted", async () => {
    const response = await post("What services do you provide?");
    const header = cookieHeader(response);
    const body = (await response.json()) as {
      success: boolean;
      reply: string;
      session: { used: number; remaining: number; limitReached: boolean };
    };
    assert.equal(response.status, 200);
    assert.equal(body.reply, ANSWER);
    assert.equal(body.session.used, 1);
    assert.equal(body.session.remaining, SESSION_MESSAGE_LIMIT - 1);
    assert.equal(body.session.limitReached, false);
    assert.match(header, new RegExp(`${CHAT_SESSION_COOKIE_DEV}=[0-9a-f-]{36}`, "i"));
    assert.match(header, /HttpOnly/i);
    assert.equal(/Secure/i.test(header), false);
    assert.match(header, /SameSite=Lax/i);
    assert.match(header, /Path=\//);
    assert.equal(/Domain=/i.test(header), false);
    assert.equal(/Max-Age=/i.test(header), false);
    assert.equal(/Expires=/i.test(header), false);
    assert.equal(header.includes("used="), false);
    const id = sessionIdFromPair(cookiePair(response));
    assert.equal(store.snapshot(id)?.used, 1);
    assert.equal(store.snapshot(id)?.holds.length, 0);
  });

  it("keeps the production cookie name secure even if a caller asks for a development cookie", () => {
    const env = process.env as Record<string, string | undefined>;
    const previous = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      const header = sessionCookieHeader("11111111-1111-4111-8111-111111111111", false);
      assert.match(header, new RegExp(`^${CHAT_SESSION_COOKIE}=`));
      assert.match(header, /HttpOnly/i);
      assert.match(header, /Secure/);
      assert.match(header, /SameSite=Lax/i);
      assert.match(header, /Path=\//);
      assert.equal(/Domain=/i.test(header), false);
      assert.equal(header.startsWith(`${CHAT_SESSION_COOKIE_DEV}=`), false);
    } finally {
      if (previous === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = previous;
    }
  });

  it("keeps the same session counter across a later request", async () => {
    const first = await post("What services do you provide?");
    const cookie = cookiePair(first);
    const second = await post("Again", cookie);
    const body = (await second.json()) as { session: { used: number } };
    assert.equal(second.status, 200);
    assert.equal(body.session.used, 2);
    assert.equal(cookiePair(second), cookie);
    assert.equal(store.snapshot(sessionIdFromPair(cookie))?.used, 2);
  });

  it("answers messages 1 through 19", async () => {
    let cookie: string | undefined;
    for (let count = 1; count < SESSION_MESSAGE_LIMIT; count += 1) {
      const response = await post(`Message ${count}`, cookie);
      cookie = cookiePair(response);
      const body = (await response.json()) as {
        reply: string;
        session: { used: number; remaining: number; limitReached: boolean };
      };
      assert.equal(response.status, 200);
      assert.equal(body.reply, ANSWER);
      assert.equal(body.session.used, count);
      assert.equal(body.session.remaining, SESSION_MESSAGE_LIMIT - count);
      assert.equal(body.session.limitReached, false);
    }
    assert.equal(retrieveCalls, SESSION_MESSAGE_LIMIT - 1);
    assert.equal(completeCalls, SESSION_MESSAGE_LIMIT - 1);
  });

  it("answers message 20 normally and reports that the limit is reached", async () => {
    let cookie: string | undefined;
    for (let count = 0; count < SESSION_MESSAGE_LIMIT - 1; count += 1) {
      const response = await post("What services do you provide?", cookie);
      cookie = cookiePair(response);
    }
    const beforeRetrieve = retrieveCalls;
    const response = await post("Thirtieth", cookie);
    const body = (await response.json()) as {
      reply: string;
      session: {
        used: number;
        remaining: number;
        limitReached: boolean;
        contact?: { email: string; phone: string; path: string };
      };
    };
    assert.equal(response.status, 200);
    assert.equal(body.reply.startsWith(ANSWER), true);
    assert.match(body.reply, /email address and phone number/);
    assert.equal(body.session.used, SESSION_MESSAGE_LIMIT);
    assert.equal(body.session.remaining, 0);
    assert.equal(body.session.limitReached, true);
    assert.equal(body.session.contact?.email, companyInfo.email);
    assert.equal(body.session.contact?.phone, companyInfo.phone);
    assert.equal(body.session.contact?.path, CONTACT_PATH);
    assert.equal(retrieveCalls, beforeRetrieve + 1);
    assert.equal(completeCalls, beforeRetrieve + 1);
  });

  it("rejects message 21 before retrieval or the chat model", async () => {
    let cookie: string | undefined;
    for (let count = 0; count < SESSION_MESSAGE_LIMIT; count += 1) {
      const response = await post("What services do you provide?", cookie);
      cookie = cookiePair(response);
    }
    const beforeRetrieve = retrieveCalls;
    const beforeComplete = completeCalls;
    const response = await post("Thirty-first", cookie);
    const body = (await response.json()) as {
      success: boolean;
      reply: string;
      session: { used: number; limitReached: boolean; contact?: { path: string } };
    };
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.match(body.reply, /email address and phone number/);
    assert.equal(body.reply.includes(companyInfo.email), false);
    assert.equal(body.reply.includes("Contact Team"), false);
    assert.equal(body.reply.includes(CONTACT_PATH), false);
    assert.equal(body.session.used, SESSION_MESSAGE_LIMIT);
    assert.equal(body.session.limitReached, true);
    assert.equal(body.session.contact?.path, CONTACT_PATH);
    assert.equal(retrieveCalls, beforeRetrieve);
    assert.equal(completeCalls, beforeComplete);
  });

  it("updates lastSeen for post-limit lead collection without raising the counter", async () => {
    let cookie: string | undefined;
    for (let count = 0; count < SESSION_MESSAGE_LIMIT; count += 1) {
      const response = await post("What services do you provide?", cookie);
      cookie = cookiePair(response);
    }
    const sessionId = sessionIdFromPair(cookie ?? "");
    const before = store.snapshot(sessionId);
    assert.equal(before?.used, SESSION_MESSAGE_LIMIT);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const response = await post("Please contact me", cookie);
    const body = (await response.json()) as { session: { used: number; limitReached: boolean } };
    assert.equal(body.session.used, SESSION_MESSAGE_LIMIT);
    assert.equal(body.session.limitReached, true);
    const after = store.snapshot(sessionId);
    assert.equal(after?.used, SESSION_MESSAGE_LIMIT);
    assert.equal((after?.lastSeen ?? 0) > (before?.lastSeen ?? 0), true);
  });

  it("does not consume a slot for an invalid request", async () => {
    const invalid = await POST(
      new Request(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      }),
    );
    assert.equal(invalid.status, 400);
    assert.equal(cookieHeader(invalid), "");
    assert.deepEqual(store.ids(), []);
    const response = await post("What services do you provide?");
    const body = (await response.json()) as { session: { used: number } };
    assert.equal(body.session.used, 1);
  });

  it("accepts one concurrent request and rejects the other at the boundary", async () => {
    let cookie: string | undefined;
    for (let count = 0; count < SESSION_MESSAGE_LIMIT - 1; count += 1) {
      const response = await post("What services do you provide?", cookie);
      cookie = cookiePair(response);
    }
    const beforeRetrieve = retrieveCalls;
    const [first, second] = await Promise.all([post("One", cookie), post("Two", cookie)]);
    const bodies = [
      (await first.json()) as { reply: string; session: { limitReached: boolean } },
      (await second.json()) as { reply: string; session: { limitReached: boolean } },
    ];
    const answers = bodies.filter((body) => body.reply.startsWith(ANSWER));
    const rejected = bodies.filter((body) => body.reply.includes("email address and phone number") && !body.reply.startsWith(ANSWER));
    assert.equal(answers.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(answers[0]?.session.limitReached, true);
    assert.equal(retrieveCalls, beforeRetrieve + 1);
    assert.equal(completeCalls, beforeRetrieve + 1);
    assert.equal(store.snapshot(sessionIdFromPair(cookie ?? ""))?.used, SESSION_MESSAGE_LIMIT);
  });

  it("counts two concurrent first requests for the same session id", async () => {
    const id = randomUUID();
    const cookie = `${CHAT_SESSION_COOKIE}=${id}`;
    const [first, second] = await Promise.all([post("One", cookie), post("Two", cookie)]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const used = [await first.json(), await second.json()].map(
      (body: { session: { used: number } }) => body.session.used,
    );
    assert.deepEqual(used.sort(), [1, 2]);
    assert.equal(store.snapshot(id)?.used, 2);
    assert.equal(retrieveCalls, 2);
  });

  it("rolls the reservation back when the chat model fails", async () => {
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    setChatDependenciesForTests({
      retrieve: async (question) => {
        retrieveCalls += 1;
        return {
          question,
          topK: 3,
          namespace: "company-knowledge",
          chunks: [
            {
              id: "company-knowledge:abc:0",
              text: "Example excerpt.",
              score: 0.4,
              sourceId: "company-knowledge",
              sourceDocument: "knowledge/company-knowledge.docx",
              sourceHash: "abc",
              chunkIndex: 0,
              title: "company-knowledge",
            },
          ],
        };
      },
      complete: async () => {
        completeCalls += 1;
        throw new Error(SECRET);
      },
    });
    try {
      const response = await post("What services do you provide?");
      const text = await response.text();
      const id = sessionIdFromPair(cookiePair(response));
      assert.equal(response.status, 500);
      assert.deepEqual(JSON.parse(text), chatErrorBody("INTERNAL_ERROR"));
      assert.equal(text.includes(SECRET), false);
      assert.equal(JSON.stringify(errors).includes(SECRET), false);
      assert.equal(store.snapshot(id)?.used, 0);
      assert.equal(store.snapshot(id)?.holds.length, 0);
      assert.equal(completeCalls, 1);
    } finally {
      console.error = original;
    }
  });

  it("returns the internal error and does not call the model when the store is unavailable", async () => {
    setSessionStoreForTests({
      async reserve() {
        throw new SessionStoreError();
      },
      async commit() {
        return false;
      },
      async rollback() {
        return false;
      },
      async readGeneration() {
        return null;
      },
      async readSnapshot() {
        return null;
      },
      async touchLastSeen() {
        return false;
      },
      async readLeadState() {
        return null;
      },
      async writeLeadState() {
        return;
      },
    });
    const response = await post("What services do you provide?");
    const body = (await response.json()) as { error?: string };
    assert.equal(response.status, 500);
    assert.equal(body.error, "INTERNAL_ERROR");
    assert.equal(retrieveCalls, 0);
    assert.equal(completeCalls, 0);
  });

  it("replaces an invalid session cookie and does not treat it as an existing counter", async () => {
    const response = await post("What services do you provide?", `${CHAT_SESSION_COOKIE}=not-a-session`);
    const pair = cookiePair(response);
    assert.equal(pair.endsWith("not-a-session"), false);
    assert.match(sessionIdFromPair(pair), /^[0-9a-f-]{36}$/i);
    const body = (await response.json()) as { session: { used: number } };
    assert.equal(body.session.used, 1);
  });
});
