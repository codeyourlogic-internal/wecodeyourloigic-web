import { randomUUID } from "node:crypto";
import { type Collection, type Document } from "mongodb";
import { SESSION_MESSAGE_LIMIT } from "@/lib/chat/contract";
import { describeMongoFailure, formatMongoFailure, getMongoClient, requireMongoDbName } from "@/lib/chat/mongo";

/** Idle reset window. A TTL index uses the same duration only as later cleanup. */
export const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;

export class SessionStoreError extends Error {
  constructor() {
    super("Session store request failed.");
    this.name = "SessionStoreError";
  }
}

export type SessionHold = {
  token: string;
  generation: string;
};

export type SessionRecord = {
  id: string;
  generation: string;
  used: number;
  lastSeen: number;
  holds: SessionHold[];
};

export type ReservedSession = {
  accepted: boolean;
  sessionId: string;
  generation: string;
  token: string;
  used: number;
};

export type SessionMutation = {
  sessionId: string;
  generation: string;
  token: string;
};

export type SessionLeadState = {
  phase: "collecting" | "ready" | "submitted";
  draft: string | null;
};

export type SessionSnapshot = {
  generation: string;
  used: number;
  lastSeen: number;
  leadPhase: SessionLeadState["phase"] | null;
};

export type SessionStore = {
  reserve(sessionId: string): Promise<ReservedSession>;
  commit(input: SessionMutation): Promise<boolean>;
  rollback(input: SessionMutation): Promise<boolean>;
  /** The generation stored on the session, or null when no document exists. Does not reserve or reset. */
  readGeneration(sessionId: string): Promise<string | null>;
  /** Cookie-scoped session metadata. Does not return the encrypted lead draft. */
  readSnapshot(sessionId: string): Promise<SessionSnapshot | null>;
  /** Records post-limit lead activity without changing the message counter. */
  touchLastSeen(sessionId: string, generation: string): Promise<boolean>;
  readLeadState(sessionId: string): Promise<SessionLeadState | null>;
  writeLeadState(sessionId: string, state: SessionLeadState): Promise<void>;
};

type SessionDocument = {
  _id: string;
  generation: string;
  used: number;
  lastSeen: Date;
  holds: SessionHold[];
  leadPhase?: "collecting" | "ready" | "submitted";
  leadDraft?: string | null;
};

/**
 * Same decision the MongoDB update pipeline makes.
 * `generation` is used only when the document is missing or idle-expired.
 * An accepted call adds this token. A rejected call leaves the record unchanged.
 */
export function reserveRecord(
  current: SessionRecord | null,
  input: { id: string; token: string; now: number; generation: string },
): SessionRecord {
  const expired = current === null || input.now - current.lastSeen >= SESSION_IDLE_MS;
  if (expired) {
    return {
      id: input.id,
      generation: input.generation,
      used: 1,
      lastSeen: input.now,
      holds: [{ token: input.token, generation: input.generation }],
    };
  }
  if (current.used >= SESSION_MESSAGE_LIMIT) {
    return current;
  }
  return {
    ...current,
    used: current.used + 1,
    lastSeen: input.now,
    holds: [...current.holds, { token: input.token, generation: current.generation }],
  };
}

export function commitRecord(current: SessionRecord, input: SessionMutation): SessionRecord {
  if (current.id !== input.sessionId || current.generation !== input.generation) return current;
  if (!current.holds.some((hold) => hold.token === input.token)) return current;
  return {
    ...current,
    holds: current.holds.filter((hold) => hold.token !== input.token),
  };
}

export function rollbackRecord(current: SessionRecord, input: SessionMutation): SessionRecord {
  if (current.id !== input.sessionId || current.generation !== input.generation) return current;
  if (current.used <= 0) return current;
  if (!current.holds.some((hold) => hold.token === input.token)) return current;
  return {
    ...current,
    used: current.used - 1,
    holds: current.holds.filter((hold) => hold.token !== input.token),
  };
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === 11000;
}

/** Retries an upsert that lost the insert race. A later duplicate still fails closed. */
export async function retryOnDuplicateKey<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isDuplicateKey(error) || attempt === 2) throw error;
    }
  }
  throw new SessionStoreError();
}

export type MemorySessionStore = SessionStore & {
  snapshot(sessionId: string): SessionRecord | null;
  ids(): string[];
  expireForTests(sessionId: string): void;
};

/**
 * Serializes updates for one session id so two overlapping calls cannot both
 * read the same counter. This models a single-document lock. It does not
 * prove that MongoDB Atlas will interleave the same calls the same way.
 */
export function createMemorySessionStore(options?: {
  now?: () => Date;
  createGeneration?: () => string;
}): MemorySessionStore {
  const records = new Map<string, SessionRecord>();
  const leads = new Map<string, SessionLeadState>();
  const tails = new Map<string, Promise<void>>();
  const now = options?.now ?? (() => new Date());
  const createGeneration = options?.createGeneration ?? randomUUID;

  function exclusive<T>(id: string, work: () => T): Promise<T> {
    const previous = tails.get(id) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    tails.set(
      id,
      previous.then(() => gate),
    );
    return previous.then(() => {
      try {
        return work();
      } finally {
        release();
      }
    });
  }

  function outcome(record: SessionRecord, token: string): ReservedSession {
    const accepted = record.holds.some((hold) => hold.token === token);
    return {
      accepted,
      sessionId: record.id,
      generation: record.generation,
      token,
      used: record.used,
    };
  }

  return {
    snapshot(sessionId) {
      const record = records.get(sessionId);
      return record ? { ...record, holds: record.holds.map((hold) => ({ ...hold })) } : null;
    },
    ids() {
      return [...records.keys()];
    },
    reserve(sessionId) {
      const token = randomUUID();
      const generation = createGeneration();
      return exclusive(sessionId, () => {
        const previous = records.get(sessionId) ?? null;
        const next = reserveRecord(previous, {
          id: sessionId,
          token,
          now: now().getTime(),
          generation,
        });
        if (!previous || previous.generation !== next.generation) leads.delete(sessionId);
        records.set(sessionId, next);
        return outcome(next, token);
      });
    },
    commit(input) {
      return exclusive(input.sessionId, () => {
        const current = records.get(input.sessionId);
        if (!current) return false;
        const next = commitRecord(current, input);
        const changed = next.holds.length !== current.holds.length;
        records.set(input.sessionId, next);
        return changed;
      });
    },
    rollback(input) {
      return exclusive(input.sessionId, () => {
        const current = records.get(input.sessionId);
        if (!current) return false;
        const next = rollbackRecord(current, input);
        const changed = next.used !== current.used;
        records.set(input.sessionId, next);
        return changed;
      });
    },
    readGeneration(sessionId) {
      return Promise.resolve(records.get(sessionId)?.generation ?? null);
    },
    readSnapshot(sessionId) {
      const record = records.get(sessionId);
      if (!record) return Promise.resolve(null);
      return Promise.resolve({
        generation: record.generation,
        used: record.used,
        lastSeen: record.lastSeen,
        leadPhase: leads.get(sessionId)?.phase ?? null,
      });
    },
    touchLastSeen(sessionId, generation) {
      return exclusive(sessionId, () => {
        const current = records.get(sessionId);
        if (!current || current.generation !== generation) return false;
        if (now().getTime() - current.lastSeen >= SESSION_IDLE_MS) return false;
        records.set(sessionId, { ...current, lastSeen: now().getTime() });
        return true;
      });
    },
    readLeadState(sessionId) {
      return Promise.resolve(leads.get(sessionId) ?? null);
    },
    writeLeadState(sessionId, state) {
      leads.set(sessionId, state);
      return Promise.resolve();
    },
    expireForTests(sessionId) {
      const current = records.get(sessionId);
      if (!current) return;
      records.set(sessionId, { ...current, lastSeen: now().getTime() - SESSION_IDLE_MS });
    },
  };
}

let storeOverride: SessionStore | null = null;

export function setSessionStoreForTests(store: SessionStore | null): void {
  storeOverride = store;
}

export function activeSessionStore(): SessionStore {
  return storeOverride ?? mongoSessionStore;
}

function logStoreFailure(error: unknown): void {
  console.error(`[chat] session store error:\n${formatMongoFailure(describeMongoFailure(error))}`);
}

function failStore(error: unknown): never {
  if (error instanceof Error && (error.message === "Missing MONGODB_URI." || error.message === "Missing MONGODB_DB_NAME.")) {
    console.error(`[chat] session store error: ${error.message}`);
  } else {
    logStoreFailure(error);
  }
  throw new SessionStoreError();
}

let indexesReady: Promise<void> | undefined;

async function sessionCollection(): Promise<Collection<SessionDocument>> {
  const client = await getMongoClient();
  const collection = client.db(requireMongoDbName()).collection<SessionDocument>("chat_sessions");
  indexesReady ??= collection
    .createIndex(
      { lastSeen: 1 },
      { name: "chat_sessions_last_seen_ttl", expireAfterSeconds: SESSION_IDLE_MS / 1000 },
    )
    .then(() => undefined)
    .catch((error: unknown) => {
      indexesReady = undefined;
      throw error;
    });
  await indexesReady;
  return collection;
}

function reservePipeline(input: { token: string; now: Date; generation: string }): Document[] {
  const cutoff = new Date(input.now.getTime() - SESSION_IDLE_MS);
  const expired = {
    $or: [{ $eq: [{ $ifNull: ["$lastSeen", null] }, null] }, { $lte: ["$lastSeen", cutoff] }],
  };
  const belowLimit = { $lt: [{ $ifNull: ["$used", 0] }, SESSION_MESSAGE_LIMIT] };
  return [
    {
      $set: {
        generation: { $cond: [expired, input.generation, "$generation"] },
        used: {
          $cond: [
            expired,
            1,
            {
              $cond: [belowLimit, { $add: [{ $ifNull: ["$used", 0] }, 1] }, { $ifNull: ["$used", 0] }],
            },
          ],
        },
        lastSeen: { $cond: [{ $or: [expired, belowLimit] }, input.now, "$lastSeen"] },
        leadPhase: { $cond: [expired, "$$REMOVE", "$leadPhase"] },
        leadDraft: { $cond: [expired, "$$REMOVE", "$leadDraft"] },
        holds: {
          $cond: [
            expired,
            [{ token: input.token, generation: input.generation }],
            {
              $cond: [
                belowLimit,
                {
                  $concatArrays: [
                    { $ifNull: ["$holds", []] },
                    [{ token: input.token, generation: "$generation" }],
                  ],
                },
                { $ifNull: ["$holds", []] },
              ],
            },
          ],
        },
      },
    },
  ];
}

function asSessionDocument(result: unknown): SessionDocument | null {
  if (!result || typeof result !== "object") return null;
  if ("value" in result) {
    const value = (result as { value: unknown }).value;
    if (!value || typeof value !== "object") return null;
    return value as SessionDocument;
  }
  if ("_id" in result && "holds" in result) return result as SessionDocument;
  return null;
}

const mongoSessionStore: SessionStore = {
  async reserve(sessionId) {
    try {
      const collection = await sessionCollection();
      const token = randomUUID();
      const generation = randomUUID();
      const now = new Date();
      const updated = await retryOnDuplicateKey(() =>
        collection.findOneAndUpdate({ _id: sessionId }, reservePipeline({ token, now, generation }), {
          upsert: true,
          returnDocument: "after",
        }),
      );
      const document = asSessionDocument(updated);
      if (!document || !Array.isArray(document.holds)) throw new Error("Session reservation returned no document.");
      const accepted = document.holds.some((hold) => hold.token === token);
      return {
        accepted,
        sessionId,
        generation: document.generation,
        token,
        used: document.used,
      };
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      failStore(error);
    }
  },
  async commit(input) {
    try {
      const collection = await sessionCollection();
      const result = await collection.updateOne(
        { _id: input.sessionId, generation: input.generation, "holds.token": input.token },
        { $pull: { holds: { token: input.token } } },
      );
      return result.matchedCount === 1;
    } catch (error) {
      failStore(error);
    }
  },
  async rollback(input) {
    try {
      const collection = await sessionCollection();
      const result = await collection.updateOne(
        {
          _id: input.sessionId,
          generation: input.generation,
          "holds.token": input.token,
          used: { $gt: 0 },
        },
        { $pull: { holds: { token: input.token } }, $inc: { used: -1 } },
      );
      return result.matchedCount === 1;
    } catch (error) {
      failStore(error);
    }
  },
  async readGeneration(sessionId) {
    try {
      const collection = await sessionCollection();
      const document = await collection.findOne({ _id: sessionId }, { projection: { generation: 1 } });
      return typeof document?.generation === "string" && document.generation ? document.generation : null;
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      failStore(error);
    }
  },
  async readSnapshot(sessionId) {
    try {
      const collection = await sessionCollection();
      const document = await collection.findOne(
        { _id: sessionId },
        { projection: { generation: 1, used: 1, lastSeen: 1, leadPhase: 1 } },
      );
      if (!document || typeof document.generation !== "string" || !document.generation) return null;
      const leadPhase =
        document.leadPhase === "collecting" || document.leadPhase === "ready" || document.leadPhase === "submitted"
          ? document.leadPhase
          : null;
      return {
        generation: document.generation,
        used: typeof document.used === "number" ? document.used : 0,
        lastSeen: document.lastSeen instanceof Date ? document.lastSeen.getTime() : 0,
        leadPhase,
      };
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      failStore(error);
    }
  },
  async touchLastSeen(sessionId, generation) {
    try {
      const collection = await sessionCollection();
      const cutoff = new Date(Date.now() - SESSION_IDLE_MS);
      const result = await collection.updateOne(
        { _id: sessionId, generation, lastSeen: { $gt: cutoff } },
        { $set: { lastSeen: new Date() } },
      );
      return result.matchedCount === 1;
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      failStore(error);
    }
  },
  async readLeadState(sessionId) {
    try {
      const collection = await sessionCollection();
      const document = await collection.findOne({ _id: sessionId }, { projection: { leadPhase: 1, leadDraft: 1 } });
      if (document?.leadPhase !== "collecting" && document?.leadPhase !== "ready" && document?.leadPhase !== "submitted") {
        return null;
      }
      return { phase: document.leadPhase, draft: document.leadDraft ?? null };
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      failStore(error);
    }
  },
  async writeLeadState(sessionId, state) {
    try {
      const collection = await sessionCollection();
      await collection.updateOne(
        { _id: sessionId },
        { $set: { leadPhase: state.phase, leadDraft: state.draft } },
      );
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      failStore(error);
    }
  },
};
