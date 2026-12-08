import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_EMBEDDING_DIMENSIONS, DEFAULT_PINECONE_NAMESPACE, type KnowledgeConfig } from "@/lib/knowledge/config";
import { KnowledgeError } from "@/lib/knowledge/errors";
import { bindVectorIndex, type VectorIndexClient } from "@/lib/knowledge/pinecone";
import { retrieveKnowledge, toRetrievedChunk } from "@/lib/knowledge/retriever";

function config(): KnowledgeConfig {
  return {
    openaiApiKey: "test-key",
    embeddingModel: "text-embedding-3-small",
    embeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    pineconeApiKey: "test-key",
    pineconeIndex: "cyl-company-knowledge-dev",
    pineconeNamespace: DEFAULT_PINECONE_NAMESPACE,
    chunkSize: 800,
    chunkOverlap: 100,
  };
}

function index(matches: unknown[]): VectorIndexClient & { queries: number } {
  const client = {
    queries: 0,
    async upsert() {
      return undefined;
    },
    async deleteMany() {
      return undefined;
    },
    async listPaginated() {
      return { vectors: [] };
    },
    async query() {
      client.queries += 1;
      return { matches };
    },
  };
  return client as unknown as VectorIndexClient & { queries: number };
}

const validMetadata = {
  text: "The team builds websites.",
  sourceId: "company-knowledge",
  sourceDocument: "knowledge/company-knowledge.docx",
  sourceHash: "abc",
  chunkIndex: 0,
  title: "company-knowledge",
  ingestedAt: "2026-12-07T00:00:00.000Z",
};

describe("pinecone search guards", () => {
  it("refuses a namespace other than company-knowledge", async () => {
    const fake = index([]);
    const searcher = bindVectorIndex(fake, config());
    await assert.rejects(
      () => searcher.search({ vector: Array(1536).fill(0), topK: 3, namespace: "other" }),
      (error: unknown) => error instanceof KnowledgeError,
    );
    assert.equal(fake.queries, 0);
  });

  it("drops matches with invalid metadata and returns no chunks", async () => {
    assert.equal(toRetrievedChunk({ id: "company-knowledge:abc:0", score: 0.2, metadata: { text: "x" } }), null);
    const fake = index([{ id: "company-knowledge:abc:0", score: 0.2, metadata: { text: "x" } }]);
    const result = await retrieveKnowledge("What services do you provide?", {
      namespace: DEFAULT_PINECONE_NAMESPACE,
      dimensions: 1536,
      embedQuery: async () => Array(1536).fill(0.1),
      searcher: bindVectorIndex(fake, config()),
    });
    assert.equal(result.topK, 3);
    assert.equal(result.namespace, "company-knowledge");
    assert.deepEqual(result.chunks, []);
  });

  it("keeps a valid match and still uses topK 3", async () => {
    let seen = 0;
    const fake = index([{ id: "company-knowledge:abc:0", score: 0.5, metadata: validMetadata }]);
    const searcher = bindVectorIndex(fake, config());
    const wrapped = {
      async search(input: { vector: number[]; topK: number; namespace: string }) {
        seen = input.topK;
        return searcher.search(input);
      },
    };
    const result = await retrieveKnowledge("What services do you provide?", {
      namespace: DEFAULT_PINECONE_NAMESPACE,
      dimensions: 1536,
      embedQuery: async () => Array(1536).fill(0.1),
      searcher: wrapped,
    });
    assert.equal(seen, 3);
    assert.equal(result.chunks[0]?.id, "company-knowledge:abc:0");
  });
});
