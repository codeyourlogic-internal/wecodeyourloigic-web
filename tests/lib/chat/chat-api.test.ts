import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT } from "@/app/api/chat/route";
import { formatAssistantReply } from "@/lib/chat/assistant-response";
import { sendChatMessage } from "@/lib/chat/client";
import { companyInfo } from "@/data/site";
import {
  chatErrorBody,
  CHAT_ERROR_MESSAGES,
  CHAT_ERROR_STATUS,
  CONTACT_PATH,
  MAX_REQUEST_BODY_BYTES,
  SESSION_MESSAGE_LIMIT,
  STUB_REPLY,
  type ChatErrorCode,
} from "@/lib/chat/contract";
import { CHAT_INTENTS } from "@/lib/chat/intents";
import { LEAD_STATUSES } from "@/lib/chat/lead";
import { resetRateLimitForTests, usePermissiveRateLimitForTests } from "@/lib/security/rate-limit";
import type { PreparedChatTurn } from "@/lib/chat/pipeline";
import { createMemoryConversationStore, setConversationStoreForTests } from "@/lib/conversations/store";
import { setChatDependenciesForTests } from "@/lib/chat/runtime";
import { createMemorySessionStore, setSessionStoreForTests } from "@/lib/chat/session-store";

const ENDPOINT = "http://localhost/api/chat/";
const SECRET = "SECRET_STACK_PATH /var/task/route.ts OPENAI_API_KEY";
const TEST_REPLY = "Test reply.";

const ERROR_KEYS = [
  "invalidJson",
  "invalidContentType",
  "messageRequired",
  "messageTooLong",
  "requestTooLarge",
  "methodNotAllowed",
  "rateLimited",
  "internal",
] as const;

function jsonRequest(body: string, headers: Record<string, string> = {}) {
  return new Request(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

/** Node requires `duplex` for a streaming request body. DOM `RequestInit` does not list it. */
function streamRequest(stream: ReadableStream<Uint8Array>, headers: Record<string, string>) {
  const init = {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  };
  return new Request(ENDPOINT, init);
}

beforeEach(() => {
  usePermissiveRateLimitForTests();
  setSessionStoreForTests(createMemorySessionStore());
  setConversationStoreForTests(createMemoryConversationStore());
  setChatDependenciesForTests({
    retrieve: async (question) => ({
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
    }),
    complete: async () => ({
      content: TEST_REPLY,
      response_metadata: { finish_reason: "stop", normalized_finish_reason: "stop" },
    }),
  });
});

afterEach(() => {
  setChatDependenciesForTests(null);
  setSessionStoreForTests(null);
  setConversationStoreForTests(null);
  resetRateLimitForTests();
});

async function readJson(response: Response) {
  return (await response.json()) as {
    success: boolean;
    reply?: string;
    error?: string;
    message?: string;
    session?: { limit: number; used: number; remaining: number; limitReached: boolean };
  };
}

describe("POST /api/chat", () => {
  it("returns the orchestrated reply for a valid message", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: "What services do you provide?" })));
    const body = await readJson(response);
    assert.equal(response.status, 200);
    assert.equal(body.success, true);
    assert.equal(body.reply, TEST_REPLY);
    assert.equal(body.session?.limit, SESSION_MESSAGE_LIMIT);
    assert.equal(body.session?.used, 1);
    assert.equal(body.session?.remaining, SESSION_MESSAGE_LIMIT - 1);
    assert.equal(body.session?.limitReached, false);
  });

  it("accepts a message of exactly 2,000 characters", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: "a".repeat(2000) })));
    assert.equal(response.status, 200);
    assert.equal((await readJson(response)).reply, TEST_REPLY);
  });

  it("trims surrounding whitespace before accepting a message", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: "  hello  " })));
    assert.equal(response.status, 200);
  });

  it("rejects a missing message", async () => {
    const response = await POST(jsonRequest("{}"));
    const body = await readJson(response);
    assert.equal(response.status, 400);
    assert.equal(body.error, "MESSAGE_REQUIRED");
    assert.equal(body.message, CHAT_ERROR_MESSAGES.MESSAGE_REQUIRED);
  });

  it("rejects an empty message", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: "" })));
    assert.equal(response.status, 400);
    assert.equal((await readJson(response)).error, "MESSAGE_REQUIRED");
  });

  it("rejects a whitespace-only message", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: " \n\t " })));
    assert.equal(response.status, 400);
    assert.equal((await readJson(response)).error, "MESSAGE_REQUIRED");
  });

  it("rejects a non-string message", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: 12 })));
    assert.equal(response.status, 400);
    assert.equal((await readJson(response)).error, "MESSAGE_REQUIRED");
  });

  it("rejects a message of 2,001 characters", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: "a".repeat(2001) })));
    const body = await readJson(response);
    assert.equal(response.status, 400);
    assert.equal(body.error, "MESSAGE_TOO_LONG");
    assert.equal(body.message, "Message is too long.");
  });

  it("rejects invalid JSON", async () => {
    const response = await POST(jsonRequest("{"));
    const body = await readJson(response);
    assert.equal(response.status, 400);
    assert.equal(body.error, "INVALID_JSON");
  });

  it("rejects a JSON array", async () => {
    const response = await POST(jsonRequest("[1]"));
    assert.equal(response.status, 400);
    assert.equal((await readJson(response)).error, "INVALID_JSON");
  });

  it("accepts a JSON content type with a charset", async () => {
    const response = await POST(
      jsonRequest(JSON.stringify({ message: "Hello" }), {
        "Content-Type": "application/json; charset=utf-8",
      }),
    );
    assert.equal(response.status, 200);
  });

  it("rejects a non-JSON content type", async () => {
    const response = await POST(
      new Request(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ message: "Hello" }),
      }),
    );
    const body = await readJson(response);
    assert.equal(response.status, 415);
    assert.equal(body.error, "INVALID_CONTENT_TYPE");
  });

  it("rejects a missing content type", async () => {
    const response = await POST(
      new Request(ENDPOINT, {
        method: "POST",
        body: JSON.stringify({ message: "Hello" }),
      }),
    );
    assert.equal(response.status, 415);
    assert.equal((await readJson(response)).error, "INVALID_CONTENT_TYPE");
  });

  it("rejects a declared Content-Length above 16 KiB", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
    const response = await POST(
      streamRequest(stream, {
        "Content-Type": "application/json",
        "Content-Length": String(MAX_REQUEST_BODY_BYTES + 1),
      }),
    );
    assert.equal(response.status, 413);
    assert.equal((await readJson(response)).error, "REQUEST_TOO_LARGE");
  });

  it("rejects an oversized body when Content-Length is missing", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(MAX_REQUEST_BODY_BYTES + 1)));
        controller.close();
      },
    });
    const response = await POST(
      streamRequest(stream, { "Content-Type": "application/json" }),
    );
    assert.equal(response.status, 413);
    assert.equal((await readJson(response)).error, "REQUEST_TOO_LARGE");
  });

  it("rejects an oversized body when Content-Length understates the stream", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(MAX_REQUEST_BODY_BYTES + 50)));
        controller.close();
      },
    });
    const response = await POST(
      streamRequest(stream, {
        "Content-Type": "application/json",
        "Content-Length": "10",
      }),
    );
    const body = await readJson(response);
    assert.equal(response.status, 413);
    assert.equal(body.error, "REQUEST_TOO_LARGE");
    assert.equal(body.message, CHAT_ERROR_MESSAGES.REQUEST_TOO_LARGE);
  });

  it("returns 500 without leaking internal details when the body stream fails", async () => {
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const stream = new ReadableStream({
        pull() {
          throw new Error(SECRET);
        },
      });
      const response = await POST(
        streamRequest(stream, { "Content-Type": "application/json" }),
      );
      const text = await response.text();
      assert.equal(response.status, 500);
      assert.equal(JSON.parse(text).error, "INTERNAL_ERROR");
      assert.equal(JSON.parse(text).message, CHAT_ERROR_MESSAGES.INTERNAL_ERROR);
      assert.equal(text.includes(SECRET), false);
      assert.equal(text.includes("route.ts"), false);
      assert.equal(text.includes("stack"), false);
      assert.equal(errors.length, 1);
      assert.equal(String(errors[0]?.[0]), "[chat] unexpected error:");
      assert.equal(errors[0]?.[1], "Error");
    } finally {
      console.error = original;
    }
  });

  it("does not log an expected validation failure", async () => {
    let called = false;
    const original = console.error;
    console.error = () => {
      called = true;
    };
    try {
      const response = await POST(jsonRequest("{"));
      assert.equal(response.status, 400);
      assert.equal(called, false);
    } finally {
      console.error = original;
    }
  });
});

describe("unsupported methods", () => {
  it("returns 405 and Allow: POST for GET, PUT, PATCH, DELETE, and HEAD", async () => {
    for (const handler of [GET, PUT, PATCH, DELETE, HEAD]) {
      const response = handler();
      const body = await readJson(response);
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "POST");
      assert.equal(body.error, "METHOD_NOT_ALLOWED");
      assert.equal(body.success, false);
    }
  });

  it("returns 204 and Allow: POST for OPTIONS", async () => {
    const response = OPTIONS();
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal(await response.text(), "");
  });
});

describe("sendChatMessage", () => {
  const originalFetch = globalThis.fetch;

  it("returns a successful reply", async () => {
    globalThis.fetch = async () =>
      Response.json({ success: true, reply: STUB_REPLY });
    try {
      assert.deepEqual(await sendChatMessage("Hello"), { ok: true, reply: STUB_REPLY });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns session metadata when the server includes it", async () => {
    const session = {
      limit: SESSION_MESSAGE_LIMIT,
      used: SESSION_MESSAGE_LIMIT,
      remaining: 0,
      limitReached: true,
      contact: {
        email: companyInfo.email,
        phone: companyInfo.phone,
        path: CONTACT_PATH,
      },
    };
    globalThis.fetch = async () => Response.json({ success: true, reply: STUB_REPLY, session });
    try {
      assert.deepEqual(await sendChatMessage("Hello"), { ok: true, reply: STUB_REPLY, session });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns a recognized error code", async () => {
    globalThis.fetch = async () =>
      Response.json(
        { success: false, error: "MESSAGE_TOO_LONG", message: "Message is too long." },
        { status: 400 },
      );
    try {
      assert.deepEqual(await sendChatMessage("Hello"), {
        ok: false,
        code: "MESSAGE_TOO_LONG",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns UNKNOWN for an unrecognized error code", async () => {
    globalThis.fetch = async () =>
      Response.json({ success: false, error: "NOPE", message: "no" }, { status: 400 });
    try {
      assert.deepEqual(await sendChatMessage("Hello"), { ok: false, code: "UNKNOWN" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns UNKNOWN for a non-JSON response", async () => {
    globalThis.fetch = async () => new Response("nope", { status: 502 });
    try {
      assert.deepEqual(await sendChatMessage("Hello"), { ok: false, code: "UNKNOWN" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns UNKNOWN when a success payload has no reply", async () => {
    globalThis.fetch = async () => Response.json({ success: true }, { status: 200 });
    try {
      assert.deepEqual(await sendChatMessage("Hello"), { ok: false, code: "UNKNOWN" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not treat a non-2xx success flag as a reply", async () => {
    globalThis.fetch = async () =>
      Response.json({ success: true, reply: STUB_REPLY }, { status: 500 });
    try {
      assert.deepEqual(await sendChatMessage("Hello"), { ok: false, code: "UNKNOWN" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects when the network request fails", async () => {
    globalThis.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    try {
      await assert.rejects(() => sendChatMessage("Hello"), { name: "TypeError" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("phase 4 chat architecture", () => {
  it("keeps the prepared intent and lead lists stable", () => {
    assert.deepEqual(CHAT_INTENTS, [
      "COMPANY_INFO",
      "SERVICES",
      "TECHNOLOGIES",
      "PROJECTS",
      "PRICING",
      "CONTACT_REQUEST",
      "MEETING_REQUEST",
      "OUT_OF_SCOPE",
      "UNKNOWN",
    ]);
    assert.deepEqual(LEAD_STATUSES, ["NEW", "QUALIFIED", "CONTACTED", "CONVERTED"]);
  });

  it("formats an internal answer without changing the HTTP stub", () => {
    const assistant = {
      kind: "informational",
      intent: "SERVICES",
      text: STUB_REPLY,
    } as const;
    const turn: PreparedChatTurn = {
      message: { message: "What services do you offer?" },
      intent: { intent: "SERVICES" },
      knowledge: { status: "not_connected" },
      assistant,
      lead: null,
    };

    assert.ok(turn.assistant);
    assert.equal(formatAssistantReply(turn.assistant), STUB_REPLY);
  });
});

describe("API contract gaps", () => {
  it("rejects JSON null and a null message without throwing", async () => {
    const nullBody = await POST(jsonRequest("null"));
    assert.equal(nullBody.status, 400);
    assert.equal((await readJson(nullBody)).error, "INVALID_JSON");

    const nullMessage = await POST(jsonRequest(JSON.stringify({ message: null })));
    assert.equal(nullMessage.status, 400);
    assert.equal((await readJson(nullMessage)).error, "MESSAGE_REQUIRED");
  });

  it("rejects a boolean message and accepts extra JSON fields", async () => {
    const booleanMessage = await POST(jsonRequest(JSON.stringify({ message: false })));
    assert.equal(booleanMessage.status, 400);
    assert.equal((await readJson(booleanMessage)).error, "MESSAGE_REQUIRED");

    const extra = await POST(jsonRequest(JSON.stringify({ message: "What services do you provide?", locale: "en" })));
    const body = await readJson(extra);
    assert.equal(extra.status, 200);
    assert.equal(body.reply, TEST_REPLY);
  });

  it("treats a body of exactly 16 KiB as readable and one byte more as too large", async () => {
    const exact = await POST(
      jsonRequest("x".repeat(MAX_REQUEST_BODY_BYTES), { "Content-Type": "application/json" }),
    );
    assert.equal(exact.status, 400);
    assert.equal((await readJson(exact)).error, "INVALID_JSON");

    const over = await POST(
      jsonRequest("x".repeat(MAX_REQUEST_BODY_BYTES + 1), { "Content-Type": "application/json" }),
    );
    assert.equal(over.status, 413);
    assert.equal((await readJson(over)).error, "REQUEST_TOO_LARGE");
  });

  it("checks length after trimming, so a long blank message is required rather than too long", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: " ".repeat(2001) })));
    assert.equal(response.status, 400);
    assert.equal((await readJson(response)).error, "MESSAGE_REQUIRED");
  });

  it("returns the shared error body for every live error code and hides internals", async () => {
    const secret = new Error(SECRET);
    const stream = new ReadableStream({
      pull() {
        throw secret;
      },
    });
    const responses: Array<{ code: ChatErrorCode; response: Response }> = [
      { code: "INVALID_JSON", response: await POST(jsonRequest("{")) },
      { code: "INVALID_CONTENT_TYPE", response: await POST(new Request(ENDPOINT, { method: "POST", body: "{}" })) },
      { code: "MESSAGE_REQUIRED", response: await POST(jsonRequest(JSON.stringify({ message: "" }))) },
      { code: "MESSAGE_TOO_LONG", response: await POST(jsonRequest(JSON.stringify({ message: "a".repeat(2001) }))) },
      { code: "REQUEST_TOO_LARGE", response: await POST(jsonRequest("x".repeat(MAX_REQUEST_BODY_BYTES + 1))) },
      { code: "METHOD_NOT_ALLOWED", response: GET() },
      { code: "INTERNAL_ERROR", response: await POST(streamRequest(stream, { "Content-Type": "application/json" })) },
    ];

    for (const item of responses) {
      const text = await item.response.text();
      assert.equal(item.response.status, CHAT_ERROR_STATUS[item.code], item.code);
      assert.deepEqual(JSON.parse(text), chatErrorBody(item.code));
      assert.equal(text.includes(SECRET), false, item.code);
      assert.equal(text.includes("route.ts"), false, item.code);
    }
  });

  it("answers a normal message and keeps the RATE_LIMITED response available", async () => {
    const response = await POST(jsonRequest(JSON.stringify({ message: "Hello" })));
    assert.equal(response.status, 200);
    assert.equal(CHAT_ERROR_STATUS.RATE_LIMITED, 429);
    assert.equal(CHAT_ERROR_MESSAGES.RATE_LIMITED.length > 0, true);
  });
});

describe("chat error translations", () => {
  it("has the same non-empty error keys in all five locales", () => {
    const locales = ["en", "hi", "de", "fr", "es"];
    for (const locale of locales) {
      const file = readFileSync(new URL(`../../../public/locales/${locale}/common.json`, import.meta.url), "utf8");
      const parsed = JSON.parse(file) as { chat?: { errors?: Record<string, unknown> } };
      const errors = parsed.chat?.errors;
      assert.ok(errors, `${locale} is missing chat.errors`);
      for (const key of ERROR_KEYS) {
        assert.equal(typeof errors[key], "string", `${locale} chat.errors.${key}`);
        assert.equal((errors[key] as string).trim().length > 0, true, `${locale} ${key} is empty`);
      }
    }
  });
});
