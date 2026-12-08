import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KnowledgeError } from "@/lib/knowledge/errors";
import { readChatModelConfig } from "@/lib/chat/model-config";

describe("chat model configuration", () => {
  it("requires a chat model and does not fall back to the embedding model", () => {
    assert.throws(
      () => readChatModelConfig({ OPENAI_API_KEY: "test-key" }),
      (error: unknown) =>
        error instanceof KnowledgeError &&
        error.code === "CONFIGURATION" &&
        error.message.includes("OPENAI_CHAT_MODEL"),
    );
    assert.throws(
      () =>
        readChatModelConfig({
          OPENAI_API_KEY: "test-key",
          OPENAI_CHAT_MODEL: "text-embedding-3-small",
        }),
      (error: unknown) => error instanceof KnowledgeError && /chat model/.test(error.message),
    );
  });

  it("reads the configured chat model without using it as an embedding model", () => {
    const config = readChatModelConfig({
      OPENAI_API_KEY: "test-key",
      OPENAI_CHAT_MODEL: "confirmed-chat-model",
      OPENAI_EMBEDDING_MODEL: "text-embedding-3-small",
    });
    assert.equal(config.chatModel, "confirmed-chat-model");
    assert.equal(config.openaiApiKey, "test-key");
    assert.equal("embeddingModel" in config, false);
  });
});
