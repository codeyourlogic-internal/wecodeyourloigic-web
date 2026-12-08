import {
  DEFAULT_TOP_K,
  MAX_QUERY_LENGTH,
  MAX_TOP_K,
  MIN_TOP_K,
} from "@/lib/knowledge/config";
import { assertVectorDimensions } from "@/lib/knowledge/embeddings";
import { KnowledgeError, wrapExternalError } from "@/lib/knowledge/errors";
import type {
  KnowledgeSearcher,
  RetrievedChunk,
  RetrievalResult,
  SearchMatch,
} from "@/lib/knowledge/types";

export type RetrievalDependencies = {
  namespace: string;
  dimensions: number;
  embedQuery: (text: string) => Promise<number[]>;
  searcher: KnowledgeSearcher;
};

export function normalizeQuestion(question: string): string {
  return question.replace(/\s+/g, " ").trim();
}

export function assertTopK(topK: number): void {
  if (!Number.isInteger(topK) || topK < MIN_TOP_K || topK > MAX_TOP_K) {
    throw new KnowledgeError(
      "QUERY_INVALID",
      `topK must be an integer from ${MIN_TOP_K} to ${MAX_TOP_K}.`,
    );
  }
}

function textValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function toRetrievedChunk(match: SearchMatch): RetrievedChunk | null {
  const metadata = match.metadata;
  const text = textValue(metadata?.text);
  const sourceId = textValue(metadata?.sourceId);
  const sourceDocument = textValue(metadata?.sourceDocument);
  const sourceHash = textValue(metadata?.sourceHash);
  const title = textValue(metadata?.title);
  const chunkIndex = metadata?.chunkIndex;
  if (
    !match.id ||
    !Number.isFinite(match.score) ||
    text === null ||
    sourceId === null ||
    sourceDocument === null ||
    sourceHash === null ||
    title === null ||
    typeof chunkIndex !== "number" ||
    !Number.isInteger(chunkIndex)
  ) {
    return null;
  }
  return {
    id: match.id,
    text,
    score: match.score,
    sourceId,
    sourceDocument,
    sourceHash,
    chunkIndex,
    title,
  };
}


export async function retrieveKnowledge(
  question: string,
  dependencies: RetrievalDependencies,
  options?: { topK?: number },
): Promise<RetrievalResult> {
  const normalized = normalizeQuestion(question);
  if (!normalized) {
    throw new KnowledgeError("QUERY_INVALID", "Question is required.");
  }
  if (normalized.length > MAX_QUERY_LENGTH) {
    throw new KnowledgeError(
      "QUERY_INVALID",
      `Question must be at most ${MAX_QUERY_LENGTH} characters.`,
    );
  }
  const topK = options?.topK ?? DEFAULT_TOP_K;
  assertTopK(topK);

  let vector: number[];
  try {
    vector = await dependencies.embedQuery(normalized);
  } catch (error) {
    throw wrapExternalError(error, "EMBEDDING", "Embedding request failed");
  }
  assertVectorDimensions([vector], dependencies.dimensions);

  let matches: SearchMatch[];
  try {
    matches = await dependencies.searcher.search({
      vector,
      topK,
      namespace: dependencies.namespace,
    });
  } catch (error) {
    throw wrapExternalError(error, "VECTOR_STORE", "Vector search failed");
  }

  const chunks = matches
    .slice(0, topK)
    .map((match) => toRetrievedChunk(match))
    .filter((chunk): chunk is RetrievedChunk => chunk !== null);

  return {
    question: normalized,
    topK,
    namespace: dependencies.namespace,
    chunks,
  };
}
