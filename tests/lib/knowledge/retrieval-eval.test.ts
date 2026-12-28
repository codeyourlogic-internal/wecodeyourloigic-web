import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_PINECONE_INDEX,
  DEFAULT_PINECONE_NAMESPACE,
  type KnowledgeConfig,
} from "@/lib/knowledge/config";
import { hashDocumentBytes } from "@/lib/knowledge/document-extractor";
import {
  checkConfiguredCompatibility,
  collectScoreBuckets,
  compareKnowledgeSource,
  observeRetrieval,
  observationHasOverlap,
  parseRetrievalLabels,
  previewText,
  remoteVectorsMatchSource,
  sectionHint,
} from "@/lib/knowledge/retrieval-eval";
import type { RetrievedChunk } from "@/lib/knowledge/types";

function chunk(overrides: Partial<RetrievedChunk> & Pick<RetrievedChunk, "id" | "text" | "chunkIndex">): RetrievedChunk {
  return {
    score: 0.8,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "abc",
    title: "company-knowledge",
    ...overrides,
  };
}

function config(overrides: Partial<KnowledgeConfig> = {}): KnowledgeConfig {
  return {
    openaiApiKey: "test-key",
    embeddingModel: DEFAULT_EMBEDDING_MODEL,
    embeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    pineconeApiKey: "test-key",
    pineconeIndex: DEFAULT_PINECONE_INDEX,
    pineconeNamespace: DEFAULT_PINECONE_NAMESPACE,
    chunkSize: 800,
    chunkOverlap: 100,
    ...overrides,
  };
}

describe("retrieval evaluation observability", () => {
  it("records the original question, normalized query, scores, and overlap indicators", () => {
    const observation = observeRetrieval({
      id: "services-list",
      question: "  What services   do you provide?  ",
      searchQuery: "What services do you provide?",
      labeled: true,
      relevantChunkIds: ["company-knowledge:abc:8"],
      chunks: [
        chunk({
          id: "company-knowledge:abc:8",
          chunkIndex: 8,
          score: 0.91,
          text: "Services CodeYourLogic provides\nThe site publishes nine offerings.",
        }),
        chunk({
          id: "company-knowledge:abc:9",
          chunkIndex: 9,
          score: 0.77,
          text: "The site publishes nine offerings. Web Development is first.",
        }),
      ],
    });

    assert.equal(observation.question, "  What services   do you provide?  ");
    assert.equal(observation.normalizedQuery, "What services do you provide?");
    assert.equal(observation.searchQuery, "What services do you provide?");
    assert.equal(observation.validResultCount, 2);
    assert.equal(observation.chunks[0]?.relevant, true);
    assert.equal(observation.chunks[1]?.relevant, false);
    assert.equal(observation.chunks[0]?.section, "Services CodeYourLogic provides");
    assert.equal(observation.chunks[1]?.adjacentToPrevious, true);
    assert.equal(observation.overlap.adjacentChunks, true);
    assert.equal(observationHasOverlap(observation), true);

    const buckets = collectScoreBuckets(observation, true);
    assert.deepEqual(buckets.relevant, [0.91]);
    assert.deepEqual(buckets.irrelevant, [0.77]);
    assert.deepEqual(buckets.unlabeled, []);
  });

  it("redacts visitor contact details from evaluation previews and questions", () => {
    const observation = observeRetrieval({
      id: "contact",
      question: "Please email me at visitor@example.com or call 9876543210",
      chunks: [
        chunk({
          id: "company-knowledge:abc:6",
          chunkIndex: 6,
          text: "Write to visitor@example.com or 9876543210. Company email is contact@codeyourlogic.com.",
        }),
      ],
    });
    assert.equal(observation.question.includes("visitor@example.com"), false);
    assert.equal(observation.question.includes("9876543210"), false);
    assert.equal(observation.chunks[0]?.preview.includes("visitor@example.com"), false);
    assert.equal(observation.chunks[0]?.preview.includes("9876543210"), false);
    assert.equal(previewText("contact@codeyourlogic.com").includes("contact@codeyourlogic.com"), true);
  });

  it("flags duplicate ids and repeated text without treating unlabeled hits as relevant", () => {
    const observation = observeRetrieval({
      id: "dup",
      question: "What is Flutter?",
      labeled: false,
      chunks: [
        chunk({ id: "company-knowledge:abc:42", chunkIndex: 42, score: 0.7, text: "Flutter is a UI toolkit." }),
        chunk({ id: "company-knowledge:abc:42", chunkIndex: 42, score: 0.69, text: "Flutter is a UI toolkit." }),
      ],
    });
    assert.equal(observation.chunks[0]?.relevant, null);
    assert.equal(observation.overlap.duplicateIds, true);
    assert.equal(observation.overlap.duplicateText, true);
    assert.deepEqual(collectScoreBuckets(observation, false).unlabeled, [0.7, 0.69]);
  });

  it("parses label files and compares the approved document hash with ingestion state", () => {
    const parsed = parseRetrievalLabels({
      sourceHash: "abc",
      cases: [
        { id: "one", question: "What services do you provide?", relevantChunkIds: ["a"] },
        { id: 2, question: "ignored" },
      ],
    });
    assert.equal(parsed.cases.length, 1);
    assert.equal(sectionHint("What a CRM is\nGeneral explanation."), "What a CRM is");
    assert.equal(sectionHint("This sentence ends with a period."), null);

    const bytes = Buffer.from("approved-document");
    const hash = hashDocumentBytes(bytes);
    const matched = compareKnowledgeSource({
      documentBytes: bytes,
      state: {
        version: 1,
        sourceId: "company-knowledge",
        sourceDocument: "knowledge/company-knowledge.docx",
        successfulHash: hash,
        ingestedAt: "2026-12-10T16:13:39.368Z",
        pending: null,
      },
      localChunkCount: 178,
    });
    const mismatched = compareKnowledgeSource({
      documentBytes: bytes,
      state: {
        version: 1,
        sourceId: "company-knowledge",
        sourceDocument: "knowledge/company-knowledge.docx",
        successfulHash: "other",
        ingestedAt: null,
        pending: null,
      },
    });
    assert.equal(matched.hashMatches, true);
    assert.equal(mismatched.hashMatches, false);
    assert.equal(checkConfiguredCompatibility(config()).defaultsMatch, true);
    assert.equal(checkConfiguredCompatibility(config({ pineconeNamespace: "other" })).defaultsMatch, false);
  });

  it("reports remote vector ids that do not match the current source hash", () => {
    const matched = remoteVectorsMatchSource({
      ids: ["company-knowledge:abc:0", "company-knowledge:abc:1"],
      sourceHash: "abc",
      expectedCount: 2,
    });
    const stale = remoteVectorsMatchSource({
      ids: ["company-knowledge:old:0", "company-knowledge:abc:0"],
      sourceHash: "abc",
      expectedCount: 2,
    });
    assert.equal(matched.matched, true);
    assert.equal(stale.matched, false);
    assert.equal(stale.foreignCount, 1);
    assert.equal(stale.missingCount, 1);
  });
});
