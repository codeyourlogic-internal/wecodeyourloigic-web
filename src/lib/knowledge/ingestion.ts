import { hashDocumentBytes } from "@/lib/knowledge/document-extractor";
import { assertVectorDimensions } from "@/lib/knowledge/embeddings";
import { KnowledgeError, wrapExternalError } from "@/lib/knowledge/errors";
import type { IngestionState, IngestionStateStore } from "@/lib/knowledge/ingestion-state";
import type { IngestionSummary, KnowledgeVector, KnowledgeWriter } from "@/lib/knowledge/types";
import { buildVectorId, selectObsoleteVectorIds } from "@/lib/knowledge/vector-ids";

export type IngestionDependencies = {
  sourceId: string;
  sourceDocument: string;
  title: string;
  dimensions: number;
  extractText: (bytes: Buffer) => Promise<string>;
  chunkText: (text: string) => Promise<string[]>;
  embedDocuments: (texts: string[]) => Promise<number[][]>;
  store: KnowledgeWriter;
  stateStore: IngestionStateStore;
  now?: () => Date;
};

function sameIdSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const expected = new Set(right);
  return left.every((id) => expected.has(id));
}

function successState(
  dependencies: IngestionDependencies,
  hash: string,
  ingestedAt: string,
): IngestionState {
  return {
    version: 1,
    sourceId: dependencies.sourceId,
    sourceDocument: dependencies.sourceDocument,
    successfulHash: hash,
    ingestedAt,
    pending: null,
  };
}

function pendingState(
  dependencies: IngestionDependencies,
  previous: IngestionState | null,
  hash: string,
  chunkCount: number,
): IngestionState {
  return {
    version: 1,
    sourceId: dependencies.sourceId,
    sourceDocument: dependencies.sourceDocument,
    successfulHash: previous?.successfulHash ?? null,
    ingestedAt: previous?.ingestedAt ?? null,
    pending: { hash, upserted: true, chunkCount },
  };
}

/**
 * Ingest one DOCX.
 * Old vectors are deleted only after the new upsert succeeds.
 * The successful hash is recorded only after that cleanup succeeds.
 */
export async function ingestKnowledgeDocument(
  bytes: Buffer,
  dependencies: IngestionDependencies,
): Promise<IngestionSummary> {
  const documentHash = hashDocumentBytes(bytes);
  const existing = await dependencies.stateStore.read();
  if (existing && existing.sourceId !== dependencies.sourceId) {
    throw new KnowledgeError(
      "CONFIGURATION",
      "Ingestion state is for a different source. It was not treated as an empty index.",
    );
  }

  const base = {
    sourceDocument: dependencies.sourceDocument,
    documentHash,
  };

  if (existing?.successfulHash === documentHash && existing.pending === null) {
    return {
      ...base,
      action: "skipped",
      extractedCharacters: null,
      chunkCount: null,
      storedVectors: 0,
      obsoleteVectorsRemoved: 0,
      result: "skipped-unchanged",
    };
  }

  const text = await dependencies.extractText(bytes);
  const chunks = await dependencies.chunkText(text);
  const ids = chunks.map((_, index) =>
    buildVectorId(dependencies.sourceId, documentHash, index),
  );
  const ingestedAt = (dependencies.now ?? (() => new Date()))().toISOString();

  if (
    existing?.pending?.hash === documentHash &&
    existing.pending.upserted &&
    existing.pending.chunkCount === chunks.length
  ) {
    const obsoleteVectorsRemoved = await dependencies.store.deleteObsolete({
      sourceId: dependencies.sourceId,
      keepHash: documentHash,
      keepCount: chunks.length,
    });
    await dependencies.stateStore.write(successState(dependencies, documentHash, ingestedAt));
    return {
      ...base,
      action: "ingested",
      extractedCharacters: text.length,
      chunkCount: chunks.length,
      storedVectors: 0,
      obsoleteVectorsRemoved,
      result: "cleanup-retried",
    };
  }

  const remoteIds = await dependencies.store.listIds(`${dependencies.sourceId}:`);
  const remoteIsComplete =
    sameIdSet(remoteIds, ids) &&
    selectObsoleteVectorIds(remoteIds, dependencies.sourceId, documentHash, ids.length).length === 0;

  if (remoteIsComplete) {
    const obsoleteVectorsRemoved = await dependencies.store.deleteObsolete({
      sourceId: dependencies.sourceId,
      keepHash: documentHash,
      keepCount: chunks.length,
    });
    await dependencies.stateStore.write(successState(dependencies, documentHash, ingestedAt));
    return {
      ...base,
      action: "ingested",
      extractedCharacters: text.length,
      chunkCount: chunks.length,
      storedVectors: 0,
      obsoleteVectorsRemoved,
      result: "recovered-existing-vectors",
    };
  }

  let vectors: number[][];
  try {
    vectors = await dependencies.embedDocuments(chunks);
  } catch (error) {
    throw wrapExternalError(error, "EMBEDDING", "Embedding request failed");
  }
  assertVectorDimensions(vectors, dependencies.dimensions);
  if (vectors.length !== chunks.length) {
    throw new KnowledgeError(
      "EMBEDDING",
      "The embedding service returned a different number of vectors than chunks.",
    );
  }

  const records: KnowledgeVector[] = chunks.map((chunk, index) => ({
    id: ids[index] ?? buildVectorId(dependencies.sourceId, documentHash, index),
    values: vectors[index] ?? [],
    metadata: {
      sourceId: dependencies.sourceId,
      sourceDocument: dependencies.sourceDocument,
      sourceHash: documentHash,
      chunkIndex: index,
      title: dependencies.title,
      text: chunk,
      ingestedAt,
    },
  }));

  try {
    await dependencies.store.upsert(records);
  } catch (error) {
    throw wrapExternalError(error, "VECTOR_STORE", "Vector upsert failed");
  }

  await dependencies.stateStore.write(
    pendingState(dependencies, existing, documentHash, chunks.length),
  );

  let obsoleteVectorsRemoved = 0;
  try {
    obsoleteVectorsRemoved = await dependencies.store.deleteObsolete({
      sourceId: dependencies.sourceId,
      keepHash: documentHash,
      keepCount: chunks.length,
    });
  } catch (error) {
    throw wrapExternalError(error, "VECTOR_STORE", "Obsolete vector cleanup failed");
  }

  await dependencies.stateStore.write(successState(dependencies, documentHash, ingestedAt));
  return {
    ...base,
    action: "ingested",
    extractedCharacters: text.length,
    chunkCount: chunks.length,
    storedVectors: records.length,
    obsoleteVectorsRemoved,
    result: "stored",
  };
}

export function formatIngestionSummary(summary: IngestionSummary): string {
  return [
    `source: ${summary.sourceDocument}`,
    `hash: ${summary.documentHash}`,
    `action: ${summary.action}`,
    `extracted characters: ${summary.extractedCharacters ?? "not extracted"}`,
    `chunks: ${summary.chunkCount ?? "not chunked"}`,
    `stored vectors: ${summary.storedVectors}`,
    `obsolete vectors removed: ${summary.obsoleteVectorsRemoved}`,
    `result: ${summary.result}`,
    "local state: .data/knowledge-ingestion-state.json is specific to this machine and is not proof the remote index is empty",
  ].join("\n");
}
