import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { chunkDocumentText } from "@/lib/knowledge/chunker";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_PINECONE_INDEX,
  DEFAULT_PINECONE_NAMESPACE,
  KNOWLEDGE_DOCUMENT_LABEL,
  KNOWLEDGE_SOURCE_ID,
  KNOWLEDGE_TITLE,
  readKnowledgeConfig,
  redactSecrets,
} from "@/lib/knowledge/config";
import { hashDocumentBytes } from "@/lib/knowledge/document-extractor";
import { KnowledgeError } from "@/lib/knowledge/errors";
import {
  formatIngestionSummary,
  ingestKnowledgeDocument,
  type IngestionDependencies,
} from "@/lib/knowledge/ingestion";
import {
  createFileIngestionState,
  readIngestionState,
  type IngestionState,
} from "@/lib/knowledge/ingestion-state";
import type { KnowledgeVector } from "@/lib/knowledge/types";
import { buildVectorId, selectObsoleteVectorIds } from "@/lib/knowledge/vector-ids";

const TEXT = "Alpha sentence. Beta sentence.";

function dependencies(bytes: Buffer, options?: { remoteIds?: string[] }) {
  const records = new Map<string, KnowledgeVector>();
  for (const id of options?.remoteIds ?? []) {
    records.set(id, {
      id,
      values: [0.1, 0.2, 0.3, 0.4],
      metadata: {
        sourceId: KNOWLEDGE_SOURCE_ID,
        sourceDocument: KNOWLEDGE_DOCUMENT_LABEL,
        sourceHash: "remote",
        chunkIndex: 0,
        title: KNOWLEDGE_TITLE,
        text: TEXT,
        ingestedAt: "2026-12-04T00:00:00.000Z",
      },
    });
  }
  const calls: string[] = [];
  let extracts = 0;
  let embeds = 0;
  const flags = { failUpsert: false, failDelete: false };
  let state: IngestionState | null = null;
  const deps: IngestionDependencies = {
    sourceId: KNOWLEDGE_SOURCE_ID,
    sourceDocument: KNOWLEDGE_DOCUMENT_LABEL,
    title: KNOWLEDGE_TITLE,
    dimensions: 4,
    extractText: async () => {
      extracts += 1;
      return TEXT;
    },
    chunkText: (text) => chunkDocumentText(text, { chunkSize: 800, chunkOverlap: 100 }),
    embedDocuments: async (texts) => {
      embeds += 1;
      calls.push("embed");
      return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
    },
    store: {
      async listIds(prefix) {
        calls.push("list");
        return [...records.keys()].filter((id) => id.startsWith(prefix));
      },
      async upsert(next) {
        calls.push("upsert");
        if (flags.failUpsert) throw new Error("upsert down");
        for (const record of next) records.set(record.id, record);
      },
      async deleteObsolete(input) {
        calls.push("delete");
        if (flags.failDelete) throw new Error("cleanup down");
        const obsolete = selectObsoleteVectorIds(
          [...records.keys()],
          input.sourceId,
          input.keepHash,
          input.keepCount,
        );
        for (const id of obsolete) records.delete(id);
        return obsolete.length;
      },
    },
    stateStore: {
      async read() {
        return state;
      },
      async write(next) {
        state = structuredClone(next);
      },
    },
    now: () => new Date("2026-12-04T00:00:00.000Z"),
  };
  return {
    deps,
    records,
    calls,
    flags,
    counts: () => ({ extracts, embeds }),
    readState: () => state,
  };
}

describe("knowledge ingestion", () => {
  it("uses a deterministic id and hashes the original bytes", async () => {
    const first = Buffer.from("file-a");
    const second = Buffer.from("file-b");
    const harness = dependencies(first);
    const summary = await ingestKnowledgeDocument(first, harness.deps);
    assert.equal(summary.documentHash, hashDocumentBytes(first));
    assert.notEqual(summary.documentHash, hashDocumentBytes(second));
    const stored = [...harness.records.values()];
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.id, buildVectorId(KNOWLEDGE_SOURCE_ID, summary.documentHash, 0));
    assert.equal(stored[0]?.metadata.text, TEXT);
    assert.equal(JSON.stringify(summary).includes(TEXT), false);
  });

  it("skips an unchanged file without extracting or writing vectors", async () => {
    const bytes = Buffer.from("unchanged");
    const harness = dependencies(bytes);
    await ingestKnowledgeDocument(bytes, harness.deps);
    const before = harness.calls.length;
    const summary = await ingestKnowledgeDocument(bytes, harness.deps);
    assert.equal(summary.result, "skipped-unchanged");
    assert.equal(summary.action, "skipped");
    assert.equal(summary.extractedCharacters, null);
    assert.equal(harness.calls.length, before);
    assert.equal(harness.counts().extracts, 1);
  });

  it("does not record a successful hash when the upsert fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cyl-ingest-"));
    const filePath = join(directory, "state.json");
    try {
      const harness = dependencies(Buffer.from("failed-upsert"));
      harness.deps.stateStore = createFileIngestionState(filePath);
      harness.flags.failUpsert = true;
      await assert.rejects(
        () => ingestKnowledgeDocument(Buffer.from("failed-upsert"), harness.deps),
        (error: unknown) => error instanceof KnowledgeError && error.code === "VECTOR_STORE",
      );
      assert.equal(await readIngestionState(filePath), null);
      assert.equal(harness.records.size, 0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("retries the same ids and removes old vectors after the document changes", async () => {
    const harness = dependencies(Buffer.from("version-1"));
    const first = await ingestKnowledgeDocument(Buffer.from("version-1"), harness.deps);
    const firstIds = [...harness.records.keys()];
    const second = await ingestKnowledgeDocument(Buffer.from("version-2"), harness.deps);
    const secondIds = [...harness.records.keys()];
    assert.notEqual(first.documentHash, second.documentHash);
    assert.deepEqual(secondIds, [buildVectorId(KNOWLEDGE_SOURCE_ID, second.documentHash, 0)]);
    assert.equal(firstIds.some((id) => secondIds.includes(id)), false);
    assert.equal(second.obsoleteVectorsRemoved, 1);
    assert.equal(harness.readState()?.successfulHash, second.documentHash);
    assert.equal(harness.readState()?.pending, null);
  });

  it("keeps the previous hash when cleanup fails and retries cleanup without a second embedding", async () => {
    const harness = dependencies(Buffer.from("cleanup"));
    await ingestKnowledgeDocument(Buffer.from("cleanup"), harness.deps);
    const previousHash = harness.readState()?.successfulHash;
    harness.flags.failDelete = true;
    await assert.rejects(() => ingestKnowledgeDocument(Buffer.from("cleanup-next"), harness.deps));
    assert.equal(harness.readState()?.successfulHash, previousHash);
    assert.equal(harness.readState()?.pending?.upserted, true);
    assert.equal(harness.readState()?.pending?.hash, hashDocumentBytes(Buffer.from("cleanup-next")));
    const embedsBeforeRetry = harness.counts().embeds;
    harness.flags.failDelete = false;
    const retried = await ingestKnowledgeDocument(Buffer.from("cleanup-next"), harness.deps);
    assert.equal(retried.result, "cleanup-retried");
    assert.equal(harness.counts().embeds, embedsBeforeRetry);
    assert.equal(harness.records.size, 1);
    assert.equal(harness.readState()?.successfulHash, retried.documentHash);
    assert.equal(harness.readState()?.pending, null);
  });

  it("recovers from a missing state file without assuming the index is empty", async () => {
    const bytes = Buffer.from("already-stored");
    const hash = hashDocumentBytes(bytes);
    const chunks = await chunkDocumentText(TEXT, { chunkSize: 800, chunkOverlap: 100 });
    const ids = chunks.map((_, index) => buildVectorId(KNOWLEDGE_SOURCE_ID, hash, index));
    const oldId = buildVectorId(KNOWLEDGE_SOURCE_ID, "a".repeat(64), 0);
    const otherSource = "other-document:ffff:0";
    const harness = dependencies(bytes, { remoteIds: [...ids, oldId, otherSource] });
    const summary = await ingestKnowledgeDocument(bytes, harness.deps);
    assert.equal(summary.result, "stored");
    assert.deepEqual(harness.calls.slice(0, 3), ["list", "embed", "upsert"]);
    assert.equal(harness.calls.at(-1), "delete");
    assert.equal(harness.records.has(oldId), false);
    assert.equal(harness.records.has(otherSource), true);
    assert.equal(harness.readState()?.successfulHash, hash);
  });

  it("records success without embedding when the remote ids already match", async () => {
    const bytes = Buffer.from("complete-remote");
    const hash = hashDocumentBytes(bytes);
    const chunks = await chunkDocumentText(TEXT, { chunkSize: 800, chunkOverlap: 100 });
    const ids = chunks.map((_, index) => buildVectorId(KNOWLEDGE_SOURCE_ID, hash, index));
    const harness = dependencies(bytes, { remoteIds: ids });
    const summary = await ingestKnowledgeDocument(bytes, harness.deps);
    assert.equal(summary.result, "recovered-existing-vectors");
    assert.equal(harness.counts().embeds, 0);
    assert.equal(harness.calls.includes("upsert"), false);
    assert.equal(harness.readState()?.successfulHash, hash);
  });

  it("does not treat an unreadable state file as an empty index", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cyl-state-"));
    const filePath = join(directory, "state.json");
    try {
      writeFileSync(filePath, "{", "utf8");
      await assert.rejects(
        () => readIngestionState(filePath),
        (error: unknown) => {
          assert.ok(error instanceof KnowledgeError);
          assert.match(error.message, /not treated as an empty index/);
          return true;
        },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("prints a summary without document text or secrets", () => {
    const summary = formatIngestionSummary({
      sourceDocument: KNOWLEDGE_DOCUMENT_LABEL,
      documentHash: "abc",
      action: "skipped",
      extractedCharacters: null,
      chunkCount: null,
      storedVectors: 0,
      obsoleteVectorsRemoved: 0,
      result: "skipped-unchanged",
    });
    assert.match(summary, /action: skipped/);
    assert.match(summary, /this machine/);
    assert.equal(summary.includes(TEXT), false);
    assert.equal(redactSecrets(`key sk-test-value leaked`, ["sk-test-value"]).includes("sk-test-value"), false);
  });
});

describe("knowledge configuration", () => {
  it("requires server keys and applies the provisional defaults", () => {
    assert.throws(
      () => readKnowledgeConfig({ PINECONE_API_KEY: "pinecone-secret" }),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.match(error.message, /OPENAI_API_KEY/);
        assert.equal(error.message.includes("pinecone-secret"), false);
        return true;
      },
    );
    const config = readKnowledgeConfig({
      OPENAI_API_KEY: "openai-secret",
      PINECONE_API_KEY: "pinecone-secret",
    });
    assert.equal(config.embeddingModel, DEFAULT_EMBEDDING_MODEL);
    assert.equal(config.embeddingDimensions, DEFAULT_EMBEDDING_DIMENSIONS);
    assert.equal(config.pineconeIndex, DEFAULT_PINECONE_INDEX);
    assert.equal(config.pineconeNamespace, DEFAULT_PINECONE_NAMESPACE);
  });

  it("rejects a non-integer embedding dimension", () => {
    assert.throws(
      () =>
        readKnowledgeConfig({
          OPENAI_API_KEY: "openai-secret",
          PINECONE_API_KEY: "pinecone-secret",
          OPENAI_EMBEDDING_DIMENSIONS: "1536.5",
        }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "CONFIGURATION",
    );
  });
});
