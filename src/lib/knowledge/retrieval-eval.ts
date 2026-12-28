import { redactContactDetails } from "@/lib/chat/redact-contact";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_PINECONE_INDEX,
  DEFAULT_PINECONE_NAMESPACE,
  KNOWLEDGE_DOCUMENT_LABEL,
  KNOWLEDGE_SOURCE_ID,
  PINECONE_METRIC,
  type KnowledgeConfig,
} from "@/lib/knowledge/config";
import { hashDocumentBytes } from "@/lib/knowledge/document-extractor";
import type { IngestionState } from "@/lib/knowledge/ingestion-state";
import type { RetrievalLabel } from "@/lib/knowledge/retrieval-metrics";
import { normalizeQuestion } from "@/lib/knowledge/retriever";
import type { RetrievedChunk } from "@/lib/knowledge/types";
import { readVectorId } from "@/lib/knowledge/vector-ids";

export const PREVIEW_LIMIT = 180;
export const OVERLAP_MATCH_LIMIT = 40;

export type RetrievalLabelFile = {
  instructions?: string;
  sourceHash?: string;
  cases: RetrievalLabel[];
};

export type ObservedChunk = {
  id: string;
  score: number;
  title: string;
  section: string | null;
  chunkIndex: number;
  sourceHash: string;
  preview: string;
  relevant: boolean | null;
  duplicateId: boolean;
  duplicateText: boolean;
  adjacentToPrevious: boolean;
  overlappingText: boolean;
};

export type OverlapIndicators = {
  duplicateIds: boolean;
  duplicateText: boolean;
  adjacentChunks: boolean;
  overlappingText: boolean;
};

export type RetrievalObservation = {
  id: string;
  question: string;
  normalizedQuery: string;
  searchQuery: string;
  validResultCount: number;
  chunks: ObservedChunk[];
  overlap: OverlapIndicators;
};

export type KnowledgeSourceCheck = {
  documentLabel: string;
  documentHash: string;
  stateHash: string | null;
  hashMatches: boolean;
  ingestedAt: string | null;
  pending: boolean;
  localChunkCount: number | null;
};

export type IndexCompatibilityCheck = {
  embeddingModel: string;
  embeddingDimensions: number;
  metric: typeof PINECONE_METRIC;
  index: string;
  namespace: string;
  defaultsMatch: boolean;
};

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function previewText(text: string, limit = PREVIEW_LIMIT): string {
  const cleaned = redactContactDetails(cleanText(text));
  return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, limit - 1)}…`;
}

/** Current metadata has no section field. The first short line is only a review hint. */
export function sectionHint(text: string): string | null {
  const line = text
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  if (!line) return null;
  if (line.length <= 80 && !/[.!?]$/.test(line)) return line;
  return null;
}

function sharedOverlap(left: string, right: string): boolean {
  const a = cleanText(left);
  const b = cleanText(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const window = Math.min(OVERLAP_MATCH_LIMIT, a.length, b.length);
  if (window < OVERLAP_MATCH_LIMIT) return a.includes(b) || b.includes(a);
  return b.includes(a.slice(-window)) || a.includes(b.slice(0, window)) || a.includes(b.slice(-window)) || b.includes(a.slice(0, window));
}

export function observeRetrieval(input: {
  id: string;
  question: string;
  searchQuery?: string;
  chunks: readonly RetrievedChunk[];
  relevantChunkIds?: readonly string[] | null;
  labeled?: boolean;
}): RetrievalObservation {
  const question = redactContactDetails(input.question);
  const normalizedQuery = normalizeQuestion(question);
  const searchQuery = normalizeQuestion(redactContactDetails(input.searchQuery ?? input.question));
  const relevant = new Set((input.relevantChunkIds ?? []).map((id) => id.trim()).filter(Boolean));
  const seenIds = new Set<string>();
  const seenText = new Set<string>();
  const chunks: ObservedChunk[] = input.chunks.map((chunk, index) => {
    const textKey = cleanText(chunk.text);
    const previous = input.chunks[index - 1];
    const duplicateId = seenIds.has(chunk.id);
    const duplicateText = seenText.has(textKey);
    seenIds.add(chunk.id);
    seenText.add(textKey);
    const adjacentToPrevious = Boolean(
      previous && previous.sourceHash === chunk.sourceHash && Math.abs(previous.chunkIndex - chunk.chunkIndex) === 1,
    );
    const overlappingText = Boolean(previous && sharedOverlap(previous.text, chunk.text));
    return {
      id: chunk.id,
      score: chunk.score,
      title: chunk.title,
      section: sectionHint(chunk.text),
      chunkIndex: chunk.chunkIndex,
      sourceHash: chunk.sourceHash,
      preview: previewText(chunk.text),
      relevant: input.labeled ? relevant.has(chunk.id) : null,
      duplicateId,
      duplicateText,
      adjacentToPrevious,
      overlappingText,
    };
  });

  return {
    id: input.id,
    question,
    normalizedQuery,
    searchQuery,
    validResultCount: chunks.length,
    chunks,
    overlap: {
      duplicateIds: chunks.some((chunk) => chunk.duplicateId),
      duplicateText: chunks.some((chunk) => chunk.duplicateText),
      adjacentChunks: chunks.some((chunk) => chunk.adjacentToPrevious),
      overlappingText: chunks.some((chunk) => chunk.overlappingText),
    },
  };
}

export function observationHasOverlap(observation: RetrievalObservation): boolean {
  return (
    observation.overlap.duplicateIds ||
    observation.overlap.duplicateText ||
    observation.overlap.adjacentChunks ||
    observation.overlap.overlappingText
  );
}

export function collectScoreBuckets(
  observation: RetrievalObservation,
  labeled: boolean,
): { relevant: number[]; irrelevant: number[]; unlabeled: number[] } {
  const relevant: number[] = [];
  const irrelevant: number[] = [];
  const unlabeled: number[] = [];
  for (const chunk of observation.chunks) {
    if (!labeled) unlabeled.push(chunk.score);
    else if (chunk.relevant) relevant.push(chunk.score);
    else irrelevant.push(chunk.score);
  }
  return { relevant, irrelevant, unlabeled };
}

export function parseRetrievalLabels(raw: unknown): RetrievalLabelFile {
  if (!raw || typeof raw !== "object") return { cases: [] };
  const file = raw as RetrievalLabelFile;
  const cases = Array.isArray(file.cases) ? file.cases : [];
  return {
    instructions: typeof file.instructions === "string" ? file.instructions : undefined,
    sourceHash: typeof file.sourceHash === "string" ? file.sourceHash : undefined,
    cases: cases.filter((item) => item && typeof item.id === "string" && typeof item.question === "string"),
  };
}

export function checkConfiguredCompatibility(config: KnowledgeConfig): IndexCompatibilityCheck {
  return {
    embeddingModel: config.embeddingModel,
    embeddingDimensions: config.embeddingDimensions,
    metric: PINECONE_METRIC,
    index: config.pineconeIndex,
    namespace: config.pineconeNamespace,
    defaultsMatch:
      config.embeddingModel === DEFAULT_EMBEDDING_MODEL &&
      config.embeddingDimensions === DEFAULT_EMBEDDING_DIMENSIONS &&
      config.pineconeIndex === DEFAULT_PINECONE_INDEX &&
      config.pineconeNamespace === DEFAULT_PINECONE_NAMESPACE,
  };
}

export function compareKnowledgeSource(input: {
  documentBytes: Buffer;
  state: IngestionState | null;
  localChunkCount?: number | null;
}): KnowledgeSourceCheck {
  const documentHash = hashDocumentBytes(input.documentBytes);
  const stateHash = input.state?.successfulHash ?? null;
  return {
    documentLabel: KNOWLEDGE_DOCUMENT_LABEL,
    documentHash,
    stateHash,
    hashMatches: Boolean(stateHash && stateHash === documentHash),
    ingestedAt: input.state?.ingestedAt ?? null,
    pending: Boolean(input.state?.pending),
    localChunkCount: input.localChunkCount ?? null,
  };
}

export function remoteVectorsMatchSource(input: {
  ids: readonly string[];
  sourceHash: string;
  expectedCount?: number | null;
}): { matched: boolean; matchingCount: number; foreignCount: number; missingCount: number | null } {
  let matchingCount = 0;
  let foreignCount = 0;
  for (const id of input.ids) {
    const parsed = readVectorId(id, KNOWLEDGE_SOURCE_ID);
    if (parsed && parsed.sourceHash === input.sourceHash) matchingCount += 1;
    else foreignCount += 1;
  }
  const missingCount =
    typeof input.expectedCount === "number" ? Math.max(0, input.expectedCount - matchingCount) : null;
  return {
    matched: foreignCount === 0 && matchingCount > 0 && (missingCount === null || missingCount === 0),
    matchingCount,
    foreignCount,
    missingCount,
  };
}
