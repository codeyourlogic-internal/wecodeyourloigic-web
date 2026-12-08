import { type Collection, type IndexDescription, type MongoClient } from "mongodb";
import { getMongoClient, redactMongoSecrets, requireMongoDbName } from "@/lib/chat/mongo";
import { retryOnDuplicateKey } from "@/lib/chat/session-store";

export type RateScope = "chat-ip" | "chat-session" | "lead-ip" | "lead-session";

export type RateConsumeInput = {
  scope: RateScope;
  subject: string;
  limit: number;
  windowMs: number;
  now: number;
};

export type RateConsumeResult = {
  allowed: boolean;
};

export type RateLimitStore = {
  consume(input: RateConsumeInput): Promise<RateConsumeResult>;
};

type RateDocument = {
  scope: RateScope;
  subject: string;
  windowStart: Date;
  expiresAt: Date;
  count: number;
};

export type RateLimitOperation = "connection" | "index" | "counter";

export const RATE_LIMIT_INDEXES: IndexDescription[] = [
  { key: { scope: 1, subject: 1, windowStart: 1 }, name: "rate_limits_window", unique: true },
  { key: { expiresAt: 1 }, name: "rate_limits_ttl", expireAfterSeconds: 0 },
];

export type RateLimitFailureFields = {
  operation: RateLimitOperation | "consume";
  name: string;
  code: string | null;
  codeName: string | null;
  message: string;
};

export class RateLimitOperationError extends Error {
  readonly operation: RateLimitOperation;
  readonly mongoCode: string | null;
  readonly codeName: string | null;

  constructor(operation: RateLimitOperation, cause: unknown) {
    const fields = readMongoFailure(cause);
    super(fields.message);
    this.name = fields.name;
    this.operation = operation;
    this.mongoCode = fields.code;
    this.codeName = fields.codeName;
  }
}

function readMongoFailure(error: unknown): Omit<RateLimitFailureFields, "operation"> {
  const record = typeof error === "object" && error !== null ? error : {};
  const code = "code" in record ? record.code : null;
  const codeName = "codeName" in record ? record.codeName : null;
  return {
    name: error instanceof Error ? error.name : "NonError",
    code: typeof code === "number" || typeof code === "string" ? String(code) : null,
    codeName: typeof codeName === "string" ? codeName : null,
    message: redactMongoSecrets(error instanceof Error ? error.message : "Rate limit storage failed."),
  };
}

export function rateLimitFailureFields(error: unknown): RateLimitFailureFields {
  if (error instanceof RateLimitOperationError) {
    return {
      operation: error.operation,
      name: error.name,
      code: error.mongoCode,
      codeName: error.codeName,
      message: error.message,
    };
  }
  return { operation: "consume", ...readMongoFailure(error) };
}

function fail(operation: RateLimitOperation, error: unknown): never {
  if (error instanceof RateLimitOperationError) throw error;
  throw new RateLimitOperationError(operation, error);
}

let indexesReady: Promise<void> | undefined;

async function rateCollection(): Promise<Collection<RateDocument>> {
  let client: MongoClient;
  try {
    client = await getMongoClient();
  } catch (error) {
    fail("connection", error);
  }
  const collection = client.db(requireMongoDbName()).collection<RateDocument>("rate_limits");
  indexesReady ??= collection
    .createIndexes(RATE_LIMIT_INDEXES)
    .then(() => undefined)
    .catch((error: unknown) => {
      indexesReady = undefined;
      fail("index", error);
    });
  try {
    await indexesReady;
  } catch (error) {
    fail("index", error);
  }
  return collection;
}

type RateCounterCollection = {
  findOneAndUpdate(
    filter: { scope: RateScope; subject: string; windowStart: Date },
    update: { $inc: { count: number }; $setOnInsert: { expiresAt: Date } },
    options: { upsert: true; returnDocument: "after" },
  ): Promise<{ count: number } | null>;
};

export async function incrementRateCounter(
  collection: RateCounterCollection,
  input: RateConsumeInput,
): Promise<number> {
  const windowStartMs = Math.floor(input.now / input.windowMs) * input.windowMs;
  const windowStart = new Date(windowStartMs);
  const expiresAt = new Date(windowStartMs + input.windowMs);
  const updated = await retryOnDuplicateKey(() =>
    collection.findOneAndUpdate(
      { scope: input.scope, subject: input.subject, windowStart },
      { $inc: { count: 1 }, $setOnInsert: { expiresAt } },
      { upsert: true, returnDocument: "after" },
    ),
  );
  if (!updated || typeof updated.count !== "number") {
    throw new Error("Rate limit update failed.");
  }
  return updated.count;
}

async function increment(input: RateConsumeInput): Promise<number> {
  try {
    const collection = await rateCollection();
    return await incrementRateCounter(collection, input);
  } catch (error) {
    fail("counter", error);
  }
}

export const mongoRateLimitStore: RateLimitStore = {
  async consume(input) {
    const count = await increment(input);
    return { allowed: count <= input.limit };
  },
};
