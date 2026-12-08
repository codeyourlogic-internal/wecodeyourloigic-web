import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  DEFAULT_PINECONE_NAMESPACE,
  DEFAULT_TOP_K,
  MAX_QUERY_LENGTH,
  MAX_TOP_K,
  readKnowledgeConfig,
} from "@/lib/knowledge/config";
import { KnowledgeError } from "@/lib/knowledge/errors";
import { assertVectorDimensions } from "@/lib/knowledge/embeddings";
import { retrieveKnowledge, type RetrievalDependencies } from "@/lib/knowledge/retriever";
import type { SearchMatch } from "@/lib/knowledge/types";

const QUESTION = "What does the team build?";

function retrieval(matches: SearchMatch[] = []) {
  const searches: Array<{ topK: number; namespace: string; dimensions: number }> = [];
  let embeddings = 0;
  const flags = { failEmbed: false, failSearch: false, vectorLength: 4 };
  const dependencies: RetrievalDependencies = {
    namespace: DEFAULT_PINECONE_NAMESPACE,
    dimensions: 4,
    embedQuery: async () => {
      embeddings += 1;
      if (flags.failEmbed) throw new Error(`sk-secret ${QUESTION}`);
      return Array.from({ length: flags.vectorLength }, () => 0.2);
    },
    searcher: {
      async search(input) {
        searches.push({
          topK: input.topK,
          namespace: input.namespace,
          dimensions: input.vector.length,
        });
        if (flags.failSearch) throw new Error("pinecone unavailable");
        return matches;
      },
    },
  };
  return { dependencies, searches, flags, embeddings: () => embeddings };
}

const match: SearchMatch = {
  id: "company-knowledge:abc:0",
  score: 0.91,
  metadata: {
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "abc",
    chunkIndex: 0,
    title: "company-knowledge",
    text: "A relevant chunk.",
  },
};

describe("knowledge retriever", () => {
  it("returns structured chunks for a valid question", async () => {
    const harness = retrieval([match]);
    const result = await retrieveKnowledge(`  ${QUESTION}  `, harness.dependencies);
    assert.equal(result.question, QUESTION);
    assert.equal(result.topK, DEFAULT_TOP_K);
    assert.equal(result.namespace, DEFAULT_PINECONE_NAMESPACE);
    assert.equal(harness.searches[0]?.topK, DEFAULT_TOP_K);
    assert.equal(harness.searches[0]?.namespace, DEFAULT_PINECONE_NAMESPACE);
    assert.deepEqual(result.chunks, [
      {
        id: match.id,
        text: "A relevant chunk.",
        score: 0.91,
        sourceId: "company-knowledge",
        sourceDocument: "knowledge/company-knowledge.docx",
        sourceHash: "abc",
        chunkIndex: 0,
        title: "company-knowledge",
      },
    ]);
    assert.equal("answer" in result, false);
  });

  it("rejects an empty question before embedding", async () => {
    const harness = retrieval();
    await assert.rejects(
      () => retrieveKnowledge(" \n\t ", harness.dependencies),
      (error: unknown) => error instanceof KnowledgeError && error.code === "QUERY_INVALID",
    );
    assert.equal(harness.embeddings(), 0);
  });

  it("rejects a question above the maximum length", async () => {
    const harness = retrieval();
    await assert.rejects(
      () => retrieveKnowledge("a".repeat(MAX_QUERY_LENGTH + 1), harness.dependencies),
      (error: unknown) => error instanceof KnowledgeError && error.code === "QUERY_INVALID",
    );
    assert.equal(harness.embeddings(), 0);
    const accepted = await retrieveKnowledge("a".repeat(MAX_QUERY_LENGTH), harness.dependencies);
    assert.equal(accepted.question.length, MAX_QUERY_LENGTH);
  });

  it("uses the default top K and allows the maximum", async () => {
    const harness = retrieval();
    await retrieveKnowledge(QUESTION, harness.dependencies);
    await retrieveKnowledge(QUESTION, harness.dependencies, { topK: MAX_TOP_K });
    assert.deepEqual(
      harness.searches.map((search) => search.topK),
      [DEFAULT_TOP_K, MAX_TOP_K],
    );
  });

  it("rejects a top K outside the allowed range before searching", async () => {
    const harness = retrieval();
    await assert.rejects(
      () => retrieveKnowledge(QUESTION, harness.dependencies, { topK: MAX_TOP_K + 1 }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "QUERY_INVALID",
    );
    await assert.rejects(() => retrieveKnowledge(QUESTION, harness.dependencies, { topK: 0 }));
    assert.equal(harness.searches.length, 0);
  });

  it("does not search when the embedding dimension does not match", async () => {
    const harness = retrieval();
    harness.flags.vectorLength = 3;
    await assert.rejects(
      () => retrieveKnowledge(QUESTION, harness.dependencies),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "CONFIGURATION");
        assert.match(error.message, /not truncated or padded/);
        return true;
      },
    );
    assert.equal(harness.searches.length, 0);
    assert.throws(() => assertVectorDimensions([[1, 2]], 4));
  });

  it("hides embedding and Pinecone failures", async () => {
    const embedFailure = retrieval();
    embedFailure.flags.failEmbed = true;
    await assert.rejects(
      () => retrieveKnowledge(QUESTION, embedFailure.dependencies),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "EMBEDDING");
        assert.equal(error.message.includes("sk-secret"), false);
        assert.equal(error.message.includes(QUESTION), false);
        return true;
      },
    );

    const searchFailure = retrieval();
    searchFailure.flags.failSearch = true;
    await assert.rejects(
      () => retrieveKnowledge(QUESTION, searchFailure.dependencies),
      (error: unknown) => error instanceof KnowledgeError && error.code === "VECTOR_STORE",
    );
  });

  it("does not read credentials while the modules are imported", () => {
    const source = readFileSync("src/lib/knowledge/retriever.ts", "utf8");
    assert.equal(source.includes("chat.completions"), false);
    assert.equal(source.includes("@langchain/openai"), false);
    const config = readKnowledgeConfig({
      OPENAI_API_KEY: "present",
      PINECONE_API_KEY: "present",
      PINECONE_NAMESPACE: "company-knowledge",
    });
    assert.equal(config.pineconeNamespace, "company-knowledge");
  });
});
