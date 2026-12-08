import { randomUUID } from "node:crypto";
import { type Collection } from "mongodb";
import type { LeadStatus } from "@/lib/chat/lead";
import { getMongoClient, requireMongoDbName } from "@/lib/chat/mongo";
import { PRECHAT_GENERATION, type StoredLead } from "@/lib/leads/types";
import type { ValidLeadInput } from "@/lib/leads/validate";

export class LeadStoreError extends Error {
  constructor() {
    super("Lead request failed.");
    this.name = "LeadStoreError";
  }
}

export type LeadInsertResult = {
  lead: StoredLead;
  duplicate: boolean;
};

type LeadCollection = {
  insertOne(document: StoredLead): Promise<unknown>;
  findOne(filter: Record<string, unknown>): Promise<StoredLead | null>;
};

function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === 11000;
}

function logStoreFailure(error: unknown): void {
  const name = error instanceof Error ? error.name : "NonError";
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? ` ${String((error as { code: unknown }).code)}`
      : "";
  console.error(`[leads] store error: ${name}${code}`);
}

export function leadDocument(input: ValidLeadInput, sessionId: string, generation: string | null, now: Date): StoredLead {
  return {
    _id: randomUUID(),
    status: "NEW",
    name: input.name,
    email: input.email,
    emailNormalized: input.emailNormalized,
    ...(input.phone ? { phone: input.phone } : {}),
    requirement: input.requirement,
    requirementNormalized: input.requirementNormalized,
    sessionId,
    generation: generation && generation.length > 0 ? generation : PRECHAT_GENERATION,
    idempotencyKey: input.idempotencyKey,
    source: "chat",
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Inserts a lead. A duplicate idempotency key or the same normalised enquiry
 * in the same anonymous session returns the existing row. A key that belongs
 * to another session does not reveal that row.
 */
export async function insertLeadDocument(collection: LeadCollection, document: StoredLead): Promise<LeadInsertResult> {
  try {
    await collection.insertOne(document);
    return { lead: document, duplicate: false };
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    const existing = await collection.findOne({
      $or: [
        { idempotencyKey: document.idempotencyKey },
        {
          emailNormalized: document.emailNormalized,
          requirementNormalized: document.requirementNormalized,
          sessionId: document.sessionId,
        },
      ],
    });
    if (!existing || existing.sessionId !== document.sessionId) {
      throw new LeadStoreError();
    }
    return { lead: existing, duplicate: true };
  }
}

export type LeadStore = {
  save(input: ValidLeadInput, sessionId: string, generation: string | null, now?: Date): Promise<LeadInsertResult>;
  list(query: { status?: LeadStatus; limit: number }): Promise<StoredLead[]>;
};

export function createMemoryLeadStore(): LeadStore {
  const leads: StoredLead[] = [];
  return {
    async save(input, sessionId, generation, now = new Date()) {
      const document = leadDocument(input, sessionId, generation, now);
      return insertLeadDocument(
        {
          async insertOne(row) {
            const conflict = leads.some(
              (lead) =>
                lead.idempotencyKey === row.idempotencyKey ||
                (lead.emailNormalized === row.emailNormalized &&
                  lead.requirementNormalized === row.requirementNormalized &&
                  lead.sessionId === row.sessionId),
            );
            if (conflict) {
              const error = new Error("E11000 duplicate key") as Error & { code: number };
              error.code = 11000;
              throw error;
            }
            leads.push(row);
          },
          async findOne(filter) {
            return findMemoryLead(leads, filter);
          },
        },
        document,
      );
    },
    async list(query) {
      const matched = leads.filter((lead) => (query.status ? lead.status === query.status : true));
      return matched
        .slice()
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
        .slice(0, query.limit);
    },
  };
}

function findMemoryLead(leads: StoredLead[], filter: Record<string, unknown>): StoredLead | null {
  const clauses = Array.isArray(filter.$or) ? filter.$or : [filter];
  return (
    leads.find((lead) =>
      clauses.some((clause) => {
        if (!clause || typeof clause !== "object") return false;
        const record = clause as Record<string, unknown>;
        if (typeof record.idempotencyKey === "string" && lead.idempotencyKey === record.idempotencyKey) return true;
        return (
          lead.emailNormalized === record.emailNormalized &&
          lead.requirementNormalized === record.requirementNormalized &&
          lead.sessionId === record.sessionId
        );
      }),
    ) ?? null
  );
}

let storeOverride: LeadStore | null = null;
let indexesReady: Promise<void> | undefined;

export function setLeadStoreForTests(store: LeadStore | null): void {
  storeOverride = store;
}

export function resetLeadIndexesForTests(): void {
  indexesReady = undefined;
}

async function leadsCollection(): Promise<Collection<StoredLead>> {
  const client = await getMongoClient();
  const collection = client.db(requireMongoDbName()).collection<StoredLead>("leads");
  indexesReady ??= collection
    .createIndexes([
      { key: { idempotencyKey: 1 }, name: "leads_idempotency_key", unique: true },
      {
        key: { emailNormalized: 1, requirementNormalized: 1, sessionId: 1 },
        name: "leads_natural_session",
        unique: true,
      },
      { key: { status: 1, createdAt: -1 }, name: "leads_status_created" },
      { key: { sessionId: 1, createdAt: -1 }, name: "leads_session_created" },
    ])
    .then(() => undefined)
    .catch((error: unknown) => {
      indexesReady = undefined;
      throw error;
    });
  await indexesReady;
  return collection;
}

const mongoLeadStore: LeadStore = {
  async save(input, sessionId, generation, now = new Date()) {
    try {
      const collection = await leadsCollection();
      return await insertLeadDocument(collection, leadDocument(input, sessionId, generation, now));
    } catch (error) {
      if (error instanceof LeadStoreError) throw error;
      logStoreFailure(error);
      throw new LeadStoreError();
    }
  },
  async list(query) {
    try {
      const collection = await leadsCollection();
      const filter = query.status ? { status: query.status } : {};
      return await collection.find(filter).sort({ createdAt: -1 }).limit(query.limit).toArray();
    } catch (error) {
      if (error instanceof LeadStoreError) throw error;
      logStoreFailure(error);
      throw new LeadStoreError();
    }
  },
};

export function activeLeadStore(): LeadStore {
  return storeOverride ?? mongoLeadStore;
}
