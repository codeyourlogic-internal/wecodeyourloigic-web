import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { deliverLeadEmail, readSmtpConfig } from "@/lib/leads/notify";
import { createMemoryLeadStore, insertLeadDocument, LeadStoreError, setLeadStoreForTests } from "@/lib/leads/store";
import { PRECHAT_GENERATION, type StoredLead } from "@/lib/leads/types";

beforeEach(() => {
  process.env.LEAD_CONTACT_SECRET = "test-lead-contact-secret";
});

afterEach(() => {
  setLeadStoreForTests(null);
});

describe("lead store", () => {
  it("returns the existing enquiry for the same session even when the generation differs", async () => {
    const leads = createMemoryLeadStore();
    const input = {
      name: "Ada Lovelace",
      email: "ada@example.com",
      phone: "+91 9241249929",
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
      emailLookup: "lookup",
      phone: "+91 9241249929",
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
      emailLookup: "other-lookup",
      phone: "+91 9241249929",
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
      emailLookup: "lookup",
      phone: "+91 9241249929",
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
