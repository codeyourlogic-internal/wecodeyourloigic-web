import { randomUUID } from "node:crypto";
import { type Collection } from "mongodb";
import { getMongoClient, requireMongoDbName } from "@/lib/chat/mongo";
import { redactContactDetails } from "@/lib/chat/redact-contact";
import type { CurrentConversation, StoredConversation, StoredMessage } from "@/lib/conversations/types";

export class ConversationStoreError extends Error {
  constructor() {
    super("Conversation request failed.");
    this.name = "ConversationStoreError";
  }
}

export type PersistTurnInput = {
  sessionId: string;
  generation: string;
  turnId: string;
  visitorText: string;
  assistantText: string;
  intent?: string;
};

export type ConversationStore = {
  persistTurn(input: PersistTurnInput): Promise<void>;
  read(sessionId: string, generation: string): Promise<CurrentConversation>;
  listRecent(limit: number): Promise<StoredConversation[]>;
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
  console.error(`[conversations] store error: ${name}${code}`);
}

function empty(generation: string | null): CurrentConversation {
  return { conversationId: null, generation, messages: [] };
}

export function createMemoryConversationStore(): ConversationStore {
  const conversations: StoredConversation[] = [];
  const messages: StoredMessage[] = [];

  return {
    async persistTurn(input) {
      await persistTurnRecords(conversations, messages, input);
    },
    async read(sessionId, generation) {
      return readRecords(conversations, messages, sessionId, generation);
    },
    async listRecent(limit) {
      return conversations
        .slice()
        .sort((left, right) => right.lastMessageAt.getTime() - left.lastMessageAt.getTime())
        .slice(0, limit);
    },
  };
}

async function persistTurnRecords(
  conversations: StoredConversation[],
  messages: StoredMessage[],
  input: PersistTurnInput,
): Promise<void> {
  const conversation = ensureMemoryConversation(conversations, input);
  const visitorAt = new Date();
  const assistantAt = new Date(visitorAt.getTime() + 1);
  const visitorInserted = insertMemoryMessage(messages, {
    _id: randomUUID(),
    conversationId: conversation._id,
    sessionId: input.sessionId,
    generation: input.generation,
    turnId: input.turnId,
    role: "visitor",
    text: redactContactDetails(input.visitorText),
    createdAt: visitorAt,
  });
  const assistantInserted = insertMemoryMessage(messages, {
    _id: randomUUID(),
    conversationId: conversation._id,
    sessionId: input.sessionId,
    generation: input.generation,
    turnId: input.turnId,
    role: "assistant",
    text: redactContactDetails(input.assistantText),
    ...(input.intent ? { intent: input.intent } : {}),
    createdAt: assistantAt,
  });
  const added = Number(visitorInserted) + Number(assistantInserted);
  if (added === 0) return;
  conversation.messageCount += added;
  conversation.lastMessageAt = assistantAt;
}

function ensureMemoryConversation(conversations: StoredConversation[], input: PersistTurnInput): StoredConversation {
  const existing = conversations.find(
    (conversation) => conversation.sessionId === input.sessionId && conversation.generation === input.generation,
  );
  if (existing) return existing;
  const now = new Date();
  const created: StoredConversation = {
    _id: randomUUID(),
    sessionId: input.sessionId,
    generation: input.generation,
    messageCount: 0,
    startedAt: now,
    lastMessageAt: now,
  };
  conversations.push(created);
  return created;
}

function insertMemoryMessage(messages: StoredMessage[], message: StoredMessage): boolean {
  const duplicate = messages.some((current) => current.turnId === message.turnId && current.role === message.role);
  if (duplicate) return false;
  messages.push(message);
  return true;
}

function readRecords(
  conversations: StoredConversation[],
  messages: StoredMessage[],
  sessionId: string,
  generation: string,
): CurrentConversation {
  const conversation = conversations.find(
    (item) => item.sessionId === sessionId && item.generation === generation,
  );
  if (!conversation) return empty(generation);
  const rows = messages
    .filter((message) => message.conversationId === conversation._id && message.sessionId === sessionId)
    .slice()
    .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
  return {
    conversationId: conversation._id,
    generation,
    messages: rows.map((message) => ({
      id: message._id,
      role: message.role,
      text: message.text,
      createdAt: message.createdAt.toISOString(),
    })),
  };
}

let storeOverride: ConversationStore | null = null;
let conversationIndexes: Promise<void> | undefined;
let messageIndexes: Promise<void> | undefined;

export function setConversationStoreForTests(store: ConversationStore | null): void {
  storeOverride = store;
}

export function resetConversationIndexesForTests(): void {
  conversationIndexes = undefined;
  messageIndexes = undefined;
}

async function conversationCollection(): Promise<Collection<StoredConversation>> {
  const client = await getMongoClient();
  const collection = client.db(requireMongoDbName()).collection<StoredConversation>("conversations");
  conversationIndexes ??= collection
    .createIndexes([
      { key: { sessionId: 1, generation: 1 }, name: "conversations_session_generation", unique: true },
      { key: { lastMessageAt: -1 }, name: "conversations_last_message" },
    ])
    .then(() => undefined)
    .catch((error: unknown) => {
      conversationIndexes = undefined;
      throw error;
    });
  await conversationIndexes;
  return collection;
}

async function messageCollection(): Promise<Collection<StoredMessage>> {
  const client = await getMongoClient();
  const collection = client.db(requireMongoDbName()).collection<StoredMessage>("messages");
  messageIndexes ??= collection
    .createIndexes([
      { key: { conversationId: 1, createdAt: 1 }, name: "messages_conversation_created" },
      { key: { sessionId: 1, generation: 1, createdAt: 1 }, name: "messages_session_generation_created" },
      { key: { turnId: 1, role: 1 }, name: "messages_turn_role", unique: true },
    ])
    .then(() => undefined)
    .catch((error: unknown) => {
      messageIndexes = undefined;
      throw error;
    });
  await messageIndexes;
  return collection;
}

async function ensureMongoConversation(
  collection: Collection<StoredConversation>,
  input: PersistTurnInput,
): Promise<StoredConversation> {
  const now = new Date();
  try {
    const updated = await collection.findOneAndUpdate(
      { sessionId: input.sessionId, generation: input.generation },
      {
        $setOnInsert: {
          _id: randomUUID(),
          sessionId: input.sessionId,
          generation: input.generation,
          messageCount: 0,
          startedAt: now,
          lastMessageAt: now,
        },
      },
      { upsert: true, returnDocument: "after" },
    );
    if (updated && updated._id) return updated;
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  }
  const existing = await collection.findOne({ sessionId: input.sessionId, generation: input.generation });
  if (!existing) throw new ConversationStoreError();
  return existing;
}

async function insertMongoMessage(collection: Collection<StoredMessage>, message: StoredMessage): Promise<boolean> {
  try {
    await collection.insertOne(message);
    return true;
  } catch (error) {
    if (isDuplicateKey(error)) return false;
    throw error;
  }
}

const mongoConversationStore: ConversationStore = {
  async persistTurn(input) {
    try {
      const conversations = await conversationCollection();
      const messages = await messageCollection();
      const conversation = await ensureMongoConversation(conversations, input);
      const visitorAt = new Date();
      const assistantAt = new Date(visitorAt.getTime() + 1);
      const visitorInserted = await insertMongoMessage(messages, {
        _id: randomUUID(),
        conversationId: conversation._id,
        sessionId: input.sessionId,
        generation: input.generation,
        turnId: input.turnId,
        role: "visitor",
        text: redactContactDetails(input.visitorText),
        createdAt: visitorAt,
      });
      const assistantInserted = await insertMongoMessage(messages, {
        _id: randomUUID(),
        conversationId: conversation._id,
        sessionId: input.sessionId,
        generation: input.generation,
        turnId: input.turnId,
        role: "assistant",
        text: redactContactDetails(input.assistantText),
        ...(input.intent ? { intent: input.intent } : {}),
        createdAt: assistantAt,
      });
      const added = Number(visitorInserted) + Number(assistantInserted);
      if (added === 0) return;
      await conversations.updateOne(
        { _id: conversation._id, sessionId: input.sessionId },
        { $inc: { messageCount: added }, $set: { lastMessageAt: assistantAt } },
      );
    } catch (error) {
      if (error instanceof ConversationStoreError) throw error;
      logStoreFailure(error);
      throw new ConversationStoreError();
    }
  },
  async read(sessionId, generation) {
    try {
      const conversations = await conversationCollection();
      const conversation = await conversations.findOne({ sessionId, generation });
      if (!conversation) return empty(generation);
      const messages = await messageCollection();
      const rows = await messages.find({ conversationId: conversation._id, sessionId }).sort({ createdAt: 1 }).toArray();
      return {
        conversationId: conversation._id,
        generation,
        messages: rows.map((message) => ({
          id: message._id,
          role: message.role,
          text: message.text,
          createdAt: message.createdAt.toISOString(),
        })),
      };
    } catch (error) {
      if (error instanceof ConversationStoreError) throw error;
      logStoreFailure(error);
      throw new ConversationStoreError();
    }
  },
  async listRecent(limit) {
    try {
      const conversations = await conversationCollection();
      return await conversations.find({}).sort({ lastMessageAt: -1 }).limit(limit).toArray();
    } catch (error) {
      if (error instanceof ConversationStoreError) throw error;
      logStoreFailure(error);
      throw new ConversationStoreError();
    }
  },
};

export function activeConversationStore(): ConversationStore {
  return storeOverride ?? mongoConversationStore;
}
