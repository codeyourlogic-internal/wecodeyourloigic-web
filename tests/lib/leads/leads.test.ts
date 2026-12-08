import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/leads/route";
import { idempotencyKeyForAttempt } from "@/lib/leads/idempotency";
import { deliverLeadEmail, readSmtpConfig } from "@/lib/leads/notify";
import { createMemoryLeadStore, insertLeadDocument, LeadStoreError, setLeadStoreForTests } from "@/lib/leads/store";
import { PRECHAT_GENERATION, type StoredLead } from "@/lib/leads/types";
import { setLeadNotifierForTests } from "@/lib/leads/http";
import { CHAT_SESSION_COOKIE } from "@/lib/chat/session";
import { createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";

const ENDPOINT = "http://localhost/api/leads/";

function cookie(sessionId = randomUUID()) {
  return { sessionId, header: `${CHAT_SESSION_COOKIE}=${sessionId}` };
}

function leadBody(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: randomUUID(),
    name: "Ada Lovelace",
    email: "Ada@Example.com",
    phone: "+91 9241249929",
    requirement: "A custom CRM",
    status: "CONVERTED",
    source: "admin",
    sessionId: "client-picked",
    generation: 99,
    ...overrides,
  };
}

function post(body: unknown, sessionCookie?: string) {
  return POST(
    new Request(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(sessionCookie ? { Cookie: sessionCookie } : {}),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  usePermissiveRateLimitForTests();
});

afterEach(() => {
  setLeadStoreForTests(null);
  setLeadNotifierForTests(null);
  setSessionStoreForTests(null);
  resetRateLimitForTests();
});

describe("lead API", () => {
  it("creates a pre-chat lead without writing a chat session", async () => {
    const sessions = createMemorySessionStore();
    const leads = createMemoryLeadStore();
    const notices: string[] = [];
    setSessionStoreForTests(sessions);
    setLeadStoreForTests(leads);
    setLeadNotifierForTests(async () => {
      notices.push("sent");
      return "not_configured";
    });
    const visitor = cookie();
    const response = await post(leadBody(), visitor.header);
    const body = (await response.json()) as { success: boolean; duplicate: boolean; notification: string; status: string };
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.duplicate, false);
    assert.equal(body.status, "NEW");
    assert.equal(body.notification, "not_configured");
    assert.equal(notices.length, 1);
    assert.equal(sessions.snapshot(visitor.sessionId), null);
    const listed = await leads.list({ limit: 10 });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.generation, PRECHAT_GENERATION);
    assert.equal(listed[0]?.source, "chat");
    assert.equal(listed[0]?.emailNormalized, "ada@example.com");
    assert.equal(listed[0]?.sessionId, visitor.sessionId);
  });

  it("uses the generation already stored for the anonymous session", async () => {
    const sessions = createMemorySessionStore();
    const leads = createMemoryLeadStore();
    setSessionStoreForTests(sessions);
    setLeadStoreForTests(leads);
    setLeadNotifierForTests(async () => "not_configured");
    const visitor = cookie();
    const reserved = await sessions.reserve(visitor.sessionId);
    const before = sessions.snapshot(visitor.sessionId)?.used;
    const response = await post(leadBody(), visitor.header);
    assert.equal(response.status, 200);
    const saved = await leads.list({ limit: 1 });
    assert.equal(saved[0]?.generation, reserved.generation);
    assert.equal(sessions.snapshot(visitor.sessionId)?.used, before);
  });

  it("returns the same lead for the same idempotency key and does not notify again", async () => {
    const leads = createMemoryLeadStore();
    let notices = 0;
    setSessionStoreForTests(createMemorySessionStore());
    setLeadStoreForTests(leads);
    setLeadNotifierForTests(async () => {
      notices += 1;
      return "sent";
    });
    const visitor = cookie();
    const payload = leadBody();
    const first = await post(payload, visitor.header);
    const second = await post(payload, visitor.header);
    const firstBody = (await first.json()) as { leadId: string; duplicate: boolean };
    const secondBody = (await second.json()) as { leadId: string; duplicate: boolean; notification: string };
    assert.equal(secondBody.leadId, firstBody.leadId);
    assert.equal(secondBody.duplicate, true);
    assert.equal(secondBody.notification, "skipped");
    assert.equal(notices, 1);
    assert.equal((await leads.list({ limit: 10 })).length, 1);
  });

  it("returns the existing enquiry for the same session even when the generation differs", async () => {
    const leads = createMemoryLeadStore();
    const input = {
      name: "Ada Lovelace",
      email: "ada@example.com",
      emailNormalized: "ada@example.com",
      requirement: "A custom CRM",
      requirementNormalized: "a custom crm",
      idempotencyKey: randomUUID(),
    };
    const first = await leads.save(input, "session-1", "generation-a");
    const second = await leads.save(
      { ...input, idempotencyKey: randomUUID() },
      "session-1",
      "generation-b",
    );
    assert.equal(second.duplicate, true);
    assert.equal(second.lead._id, first.lead._id);
    const otherSession = await leads.save(
      { ...input, idempotencyKey: randomUUID() },
      "session-2",
      "generation-a",
    );
    assert.equal(otherSession.duplicate, false);
  });

  it("resolves a concurrent duplicate-key insert to the saved lead", async () => {
    let inserted: StoredLead | null = null;
    const waiting: Array<() => void> = [];
    const collection = {
      async insertOne(document: StoredLead) {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === 2) {
            const queued = waiting.splice(0, waiting.length);
            for (const release of queued) release();
          }
        });
        if (inserted) {
          const error = new Error("E11000 duplicate key") as Error & { code: number };
          error.code = 11000;
          throw error;
        }
        inserted = document;
      },
      async findOne() {
        return inserted;
      },
    };
    const base = {
      _id: "",
      status: "NEW" as const,
      name: "Ada",
      email: "ada@example.com",
      emailNormalized: "ada@example.com",
      requirement: "CRM",
      requirementNormalized: "crm",
      sessionId: "session-1",
      generation: PRECHAT_GENERATION,
      idempotencyKey: randomUUID(),
      source: "chat" as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const [first, second] = await Promise.all([
      insertLeadDocument(collection, { ...base, _id: randomUUID() }),
      insertLeadDocument(collection, { ...base, _id: randomUUID() }),
    ]);
    assert.equal(first.lead._id, second.lead._id);
    assert.equal(first.duplicate !== second.duplicate, true);
  });

  it("does not return a lead that belongs to another session", async () => {
    const existing: StoredLead = {
      _id: randomUUID(),
      status: "NEW",
      name: "Other",
      email: "other@example.com",
      emailNormalized: "other@example.com",
      requirement: "Site",
      requirementNormalized: "site",
      sessionId: "someone-else",
      generation: PRECHAT_GENERATION,
      idempotencyKey: randomUUID(),
      source: "chat",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await assert.rejects(
      insertLeadDocument(
        {
          async insertOne() {
            const error = new Error("E11000 duplicate key") as Error & { code: number };
            error.code = 11000;
            throw error;
          },
          async findOne() {
            return existing;
          },
        },
        { ...existing, _id: randomUUID(), sessionId: "visitor" },
      ),
      (error: unknown) => error instanceof LeadStoreError,
    );
  });

  it("rejects a missing cookie and invalid fields", async () => {
    setSessionStoreForTests(createMemorySessionStore());
    setLeadStoreForTests(createMemoryLeadStore());
    const missing = await post(leadBody());
    assert.equal(missing.status, 401);
    const visitor = cookie();
    const invalid = await post(leadBody({ email: "not-an-email", name: "" }), visitor.header);
    const body = (await invalid.json()) as { error: string; fields?: { email?: string; name?: string } };
    assert.equal(invalid.status, 400);
    assert.equal(body.error, "VALIDATION_FAILED");
    assert.equal(typeof body.fields?.email, "string");
    assert.equal(typeof body.fields?.name, "string");
  });

  it("keeps the saved lead when notification fails", async () => {
    const leads = createMemoryLeadStore();
    setSessionStoreForTests(createMemorySessionStore());
    setLeadStoreForTests(leads);
    setLeadNotifierForTests(async () => {
      throw new Error("smtp down");
    });
    const response = await post(leadBody(), cookie().header);
    const body = (await response.json()) as { success: boolean; notification: string };
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.notification, "failed");
    assert.equal((await leads.list({ status: "NEW", limit: 5 })).length, 1);
  });
});

describe("lead notification", () => {
  it("reports missing SMTP configuration and a send failure without throwing", async () => {
    assert.equal(readSmtpConfig({}), null);
    const config = {
      host: "smtp.example.com",
      port: 587,
      user: "mailer",
      pass: "secret",
      from: "leads@example.com",
      notifyTo: "team@example.com",
    };
    const lead = {
      _id: randomUUID(),
      status: "NEW" as const,
      name: "Ada",
      email: "ada@example.com",
      emailNormalized: "ada@example.com",
      requirement: "CRM",
      requirementNormalized: "crm",
      sessionId: "session",
      generation: PRECHAT_GENERATION,
      idempotencyKey: randomUUID(),
      source: "chat" as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    assert.equal(await deliverLeadEmail(lead, config, async () => undefined), "sent");
    assert.equal(
      await deliverLeadEmail(lead, config, async () => {
        throw new Error("mailbox unavailable");
      }),
      "failed",
    );
  });
});

describe("lead idempotency keys", () => {
  it("reuses a key for the same attempt and creates one after the payload changes", () => {
    const first = idempotencyKeyForAttempt(null, "a", () => "key-1");
    const retry = idempotencyKeyForAttempt(first, "a", () => "key-2");
    const edited = idempotencyKeyForAttempt(retry, "b", () => "key-3");
    assert.equal(retry.key, "key-1");
    assert.equal(edited.key, "key-3");
  });
});
