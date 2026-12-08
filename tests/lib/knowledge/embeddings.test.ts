import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_EMBEDDING_DIMENSIONS, DEFAULT_EMBEDDING_MODEL, type KnowledgeConfig } from "@/lib/knowledge/config";
import { createEmbeddingClient, EMBEDDING_MAX_RETRIES, EMBEDDING_TIMEOUT_MS } from "@/lib/knowledge/embeddings";

function config(): KnowledgeConfig {
  return {
    openaiApiKey: "test-key",
    embeddingModel: DEFAULT_EMBEDDING_MODEL,
    embeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    pineconeApiKey: "test-key",
    pineconeIndex: "cyl-company-knowledge-dev",
    pineconeNamespace: "company-knowledge",
    chunkSize: 800,
    chunkOverlap: 100,
  };
}

describe("embedding client", () => {
  it("uses zero retries, a 20 second timeout, and the existing model", () => {
    const client = createEmbeddingClient(config());
    const retries = (client.caller as unknown as { maxRetries?: number }).maxRetries;
    assert.equal(EMBEDDING_MAX_RETRIES, 0);
    assert.equal(EMBEDDING_TIMEOUT_MS, 20_000);
    assert.equal(retries, 0);
    assert.equal(client.timeout, 20_000);
    assert.equal(client.model, "text-embedding-3-small");
    assert.equal(client.dimensions, 1536);
  });
});
