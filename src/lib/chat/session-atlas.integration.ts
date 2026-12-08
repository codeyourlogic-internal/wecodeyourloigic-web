import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { closeMongoClientForTests, getMongoClient, requireMongoDbName } from "@/lib/chat/mongo";
import { SESSION_IDLE_MS, activeSessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";

type StoredSession = {
  _id: string;
  generation: string;
  used: number;
  lastSeen: Date;
  holds: { token: string; generation: string }[];
};

/**
 * Runs against the Atlas cluster named by the local environment.
 * It writes only session ids created in this file and deletes those ids afterward.
 */

const APPROVED_DB_NAME = "CodeyouLogic";
const createdIds: string[] = [];

function testSessionId(): string {
  const id = `verify-session-${randomUUID()}`;
  createdIds.push(id);
  return id;
}

function safeError(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  const record = typeof error === "object" && error !== null ? error : {};
  const code = "code" in record ? String((record as { code: unknown }).code) : "";
  const codeName = "codeName" in record ? String((record as { codeName: unknown }).codeName) : "";
  const message = (error instanceof Error ? error.message : "")
    .replace(/mongodb(?:\+srv)?:\/\/[^@\s]+@/gi, "mongodb://***@")
    .replace(/\/\/[^@\s]+@/g, "//***@")
    .slice(0, 240);
  return [name, code, codeName, message].filter(Boolean).join(" ");
}

describe("Atlas session store", () => {
  after(async () => {
    try {
      if (createdIds.length === 0) return;
      const client = await getMongoClient();
      const result = await client
        .db(requireMongoDbName())
        .collection<StoredSession>("chat_sessions")
        .deleteMany({ _id: { $in: createdIds } });
      assert.equal(result.deletedCount <= createdIds.length, true);
    } catch (error) {
      console.error("[atlas-test] cleanup failed:", safeError(error));
      throw error;
    } finally {
      await closeMongoClientForTests();
    }
  });

  it("uses the approved database, then reserves, commits, rolls back, resets, and handles concurrent reserves", async () => {
    setSessionStoreForTests(null);
    const dbName = requireMongoDbName();
    assert.equal(dbName, APPROVED_DB_NAME);

    let client;
    try {
      client = await getMongoClient();
    } catch (error) {
      assert.fail(`MongoDB connection failed: ${safeError(error)}`);
    }

    const database = client.db(dbName);
    assert.equal(database.databaseName, APPROVED_DB_NAME);
    const store = activeSessionStore();
    const collection = database.collection<StoredSession>("chat_sessions");

    const firstId = testSessionId();
    const reserved = await store.reserve(firstId);
    assert.equal(reserved.accepted, true);
    assert.equal(reserved.used, 1);

    const names = (await database.listCollections({ name: "chat_sessions" }).toArray()).map((item) => item.name);
    assert.equal(names.includes("chat_sessions"), true);
    const indexes = await collection.indexes();
    const ttl = indexes.find((index) => index.name === "chat_sessions_last_seen_ttl");
    assert.ok(ttl);
    assert.equal(ttl.expireAfterSeconds, SESSION_IDLE_MS / 1000);

    assert.equal(await store.commit(reserved), true);
    const committed = await collection.findOne({ _id: firstId });
    assert.equal(committed?.used, 1);
    assert.deepEqual(committed?.holds, []);
    assert.equal(await store.commit(reserved), false);
    assert.equal((await collection.findOne({ _id: firstId }))?.used, 1);

    const rollbackId = testSessionId();
    const held = await store.reserve(rollbackId);
    assert.equal(await store.rollback(held), true);
    assert.equal((await collection.findOne({ _id: rollbackId }))?.used, 0);
    assert.equal(await store.rollback(held), false);
    assert.equal((await collection.findOne({ _id: rollbackId }))?.used, 0);

    const resetId = testSessionId();
    const original = await store.reserve(resetId);
    const stale = new Date(Date.now() - SESSION_IDLE_MS - 60_000);
    await collection.updateOne({ _id: resetId }, { $set: { lastSeen: stale } });
    const reset = await store.reserve(resetId);
    assert.equal(reset.accepted, true);
    assert.equal(reset.used, 1);
    assert.notEqual(reset.generation, original.generation);
    assert.equal(await store.rollback(original), false);
    const afterReset = await collection.findOne({ _id: resetId });
    assert.equal(afterReset?.used, 1);
    assert.equal(afterReset?.generation, reset.generation);
    assert.deepEqual(
      afterReset?.holds.map((hold) => hold.token),
      [reset.token],
    );

    const concurrentId = testSessionId();
    const [left, right] = await Promise.all([store.reserve(concurrentId), store.reserve(concurrentId)]);
    assert.equal(left.accepted, true);
    assert.equal(right.accepted, true);
    assert.equal((await collection.findOne({ _id: concurrentId }))?.used, 2);
    assert.equal((await collection.findOne({ _id: concurrentId }))?.holds?.length, 2);
  });
});
