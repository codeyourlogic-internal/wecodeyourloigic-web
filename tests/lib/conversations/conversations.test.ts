import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it } from "node:test";
import { POST } from "@/app/api/chat/route";
import { GET } from "@/app/api/conversations/current/route";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { CHAT_SESSION_COOKIE } from "@/lib/chat/session";
import { createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";
import { mergeRestoredMessages, type WidgetMessage } from "@/lib/conversations/history";
import {
  createMemoryConversationStore,
  setConversationStoreForTests,
  type ConversationStore,
} from "@/lib/conversations/store";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";

const CHAT = "http://localhost/api/chat/";
const CURRENT = "http://localhost/api/conversations/current/";

function excerpt(question: string) {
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
}

function chat(message: string, cookie?: string) {
  return POST(
    new Request(CHAT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify({ message }),
    }),
  );
}

beforeEach(() => {
  usePermissiveRateLimitForTests();
});

afterEach(() => {
  setChatDependenciesForTests(null);
  setSessionStoreForTests(null);
  setConversationStoreForTests(null);
  resetRateLimitForTests();
});

describe("conversation persistence", () => {
  it("stores a committed turn and skips a rolled-back turn", async () => {
    const sessions = createMemorySessionStore();
    const conversations = createMemoryConversationStore();
    setSessionStoreForTests(sessions);
    setConversationStoreForTests(conversations);
    setChatDependenciesForTests({
      retrieve: async (question) => excerpt(question),
      complete: async () => ({
        content: "The team builds websites.",
        response_metadata: { finish_reason: "stop" },
      }),
    });

    const saved = await chat("What services do you provide?");
    assert.equal(saved.status, 200);
    const pair = saved.headers.get("set-cookie")?.split(";")[0] ?? "";
    const sessionId = pair.slice(pair.indexOf("=") + 1);
    const generation = sessions.snapshot(sessionId)?.generation ?? "";
    const current = await conversations.read(sessionId, generation);
    assert.equal(current.messages.length, 2);
    assert.equal(current.messages[0]?.role, "visitor");
    assert.equal(current.messages[1]?.role, "assistant");
    assert.equal(current.messages[1]?.text, "The team builds websites.");
    assert.equal(JSON.stringify(current).includes("Example excerpt."), false);

    setChatDependenciesForTests({
      retrieve: async (question) => excerpt(question),
      complete: async () => {
        throw new Error("provider failed");
      },
    });
    const failed = await chat("What services do you provide?", pair);
    assert.equal(failed.status, 500);
    const afterFailure = await conversations.read(sessionId, generation);
    assert.equal(afterFailure.messages.length, 2);
    assert.equal(sessions.snapshot(sessionId)?.used, 1);
  });

  it("keeps generations separate and ignores a repeated turn id", async () => {
    const conversations = createMemoryConversationStore();
    await conversations.persistTurn({
      sessionId: "session",
      generation: "gen-1",
      turnId: "turn-1",
      visitorText: "First",
      assistantText: "Answer one",
      intent: "SERVICES",
    });
    await conversations.persistTurn({
      sessionId: "session",
      generation: "gen-1",
      turnId: "turn-1",
      visitorText: "First",
      assistantText: "Answer one",
      intent: "SERVICES",
    });
    await conversations.persistTurn({
      sessionId: "session",
      generation: "gen-2",
      turnId: "turn-2",
      visitorText: "Second",
      assistantText: "Answer two",
    });
    const first = await conversations.read("session", "gen-1");
    const second = await conversations.read("session", "gen-2");
    assert.equal(first.messages.length, 2);
    assert.equal(second.messages.map((message) => message.text).join(" "), "Second Answer two");
    const listed = await conversations.listRecent(10);
    assert.equal(listed.length, 2);
  });

  it("returns only the current visitor conversation and an empty thread otherwise", async () => {
    const sessions = createMemorySessionStore();
    const conversations = createMemoryConversationStore();
    setSessionStoreForTests(sessions);
    setConversationStoreForTests(conversations);
    const sessionId = randomUUID();
    const reserved = await sessions.reserve(sessionId);
    await conversations.persistTurn({
      sessionId,
      generation: reserved.generation,
      turnId: "turn",
      visitorText: "Hello",
      assistantText: "Hi",
    });
    await conversations.persistTurn({
      sessionId: randomUUID(),
      generation: reserved.generation,
      turnId: "other",
      visitorText: "Secret",
      assistantText: "Hidden",
    });

    const empty = await GET(new Request(CURRENT));
    assert.equal(empty.status, 200);
    const emptyBody = (await empty.json()) as { messages: unknown[] };
    assert.deepEqual(emptyBody.messages, []);

    const response = await GET(
      new Request(CURRENT, { headers: { Cookie: `${CHAT_SESSION_COOKIE}=${sessionId}` } }),
    );
    const body = (await response.json()) as {
      messages: Array<{ text: string }>;
      generation: string | null;
      leadPhase: string | null;
      session: { used: number; limitReached: boolean } | null;
    };
    assert.deepEqual(
      body.messages.map((message) => message.text),
      ["Hello", "Hi"],
    );
    assert.equal(body.generation, reserved.generation);
    assert.equal(body.session?.used, 1);
    assert.equal(body.leadPhase, null);
    assert.equal(JSON.stringify(body).includes("Secret"), false);
  });

  it("does not restore previous-generation messages after an idle reset", async () => {
    const sessions = createMemorySessionStore();
    const conversations = createMemoryConversationStore();
    setSessionStoreForTests(sessions);
    setConversationStoreForTests(conversations);
    const sessionId = randomUUID();
    const first = await sessions.reserve(sessionId);
    await sessions.commit(first);
    await conversations.persistTurn({
      sessionId,
      generation: first.generation,
      turnId: first.token,
      visitorText: "Old generation",
      assistantText: "Old reply",
    });
    sessions.expireForTests(sessionId);
    const expired = await GET(
      new Request(CURRENT, { headers: { Cookie: `${CHAT_SESSION_COOKIE}=${sessionId}` } }),
    );
    const expiredBody = (await expired.json()) as { messages: unknown[]; generation: string | null };
    assert.deepEqual(expiredBody.messages, []);
    assert.equal(expiredBody.generation, null);

    const next = await sessions.reserve(sessionId);
    assert.notEqual(next.generation, first.generation);
    await conversations.persistTurn({
      sessionId,
      generation: next.generation,
      turnId: next.token,
      visitorText: "New generation",
      assistantText: "New reply",
    });
    const restored = await GET(
      new Request(CURRENT, { headers: { Cookie: `${CHAT_SESSION_COOKIE}=${sessionId}` } }),
    );
    const restoredBody = (await restored.json()) as { messages: Array<{ text: string }>; generation: string | null };
    assert.deepEqual(
      restoredBody.messages.map((message) => message.text),
      ["New generation", "New reply"],
    );
    assert.equal(restoredBody.generation, next.generation);
    assert.equal(JSON.stringify(restoredBody).includes("Old generation"), false);
  });

  it("returns a failed history read instead of an empty successful transcript", async () => {
    const sessions = createMemorySessionStore();
    setSessionStoreForTests(sessions);
    const sessionId = randomUUID();
    await sessions.reserve(sessionId);
    setConversationStoreForTests({
      async persistTurn() {},
      async read() {
        throw new Error("database unavailable");
      },
      async listRecent() {
        return [];
      },
    });
    const response = await GET(
      new Request(CURRENT, { headers: { Cookie: `${CHAT_SESSION_COOKIE}=${sessionId}` } }),
    );
    assert.equal(response.status, 500);
    const body = (await response.json()) as { success: boolean; messages?: unknown };
    assert.equal(body.success, false);
    assert.equal(body.messages, undefined);
  });

  it("still returns the chat answer when conversation persistence fails", async () => {
    const sessions = createMemorySessionStore();
    setSessionStoreForTests(sessions);
    const failing: ConversationStore = {
      async persistTurn() {
        throw new Error("disk full");
      },
      async read() {
        return { conversationId: null, generation: null, messages: [] };
      },
      async listRecent() {
        return [];
      },
    };
    setConversationStoreForTests(failing);
    setChatDependenciesForTests({
      retrieve: async (question) => excerpt(question),
      complete: async () => ({ content: "Saved answer.", response_metadata: { finish_reason: "stop" } }),
    });
    const response = await chat("What services do you provide?");
    const body = (await response.json()) as { success: boolean; reply: string };
    assert.equal(response.status, 200);
    assert.equal(body.reply, "Saved answer.");
    const pair = response.headers.get("set-cookie")?.split(";")[0] ?? "";
    const sessionId = pair.slice(pair.indexOf("=") + 1);
    assert.equal(sessions.snapshot(sessionId)?.used, 1);
  });
});

describe("restored chat messages", () => {
  it("does not append history after the visitor already has messages on screen", () => {
    const current: WidgetMessage[] = [{ id: "local", role: "user", text: "Hello" }];
    const restored: WidgetMessage[] = [
      { id: "local", role: "user", text: "Hello" },
      { id: "server", role: "assistant", text: "Hi" },
    ];
    assert.equal(mergeRestoredMessages(current, restored), current);
    assert.deepEqual(mergeRestoredMessages([], restored), restored);
  });
});
