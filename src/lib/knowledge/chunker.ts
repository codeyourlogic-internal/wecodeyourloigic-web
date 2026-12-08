import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import {
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  MAX_CHUNK_OVERLAP,
  MAX_CHUNK_SIZE,
} from "@/lib/knowledge/config";
import { KnowledgeError } from "@/lib/knowledge/errors";

/**
 * Chunk limits are character counts, not token counts.
 * The initial size is 800 characters with 100 characters of overlap.
 * Size cannot exceed 1200 characters. Overlap cannot exceed 200 characters
 * and must be smaller than the chunk size.
 */
export type ChunkConfig = {
  chunkSize: number;
  chunkOverlap: number;
};

export const DEFAULT_CHUNK_CONFIG: ChunkConfig = {
  chunkSize: DEFAULT_CHUNK_SIZE,
  chunkOverlap: DEFAULT_CHUNK_OVERLAP,
};

export function assertChunkConfig(config: ChunkConfig): void {
  const { chunkSize, chunkOverlap } = config;
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) {
    throw new KnowledgeError(
      "CHUNK_CONFIG",
      `Chunk size must be an integer from 1 to ${MAX_CHUNK_SIZE} characters. The limit is character-based, not token-based.`,
    );
  }
  if (
    !Number.isInteger(chunkOverlap) ||
    chunkOverlap < 0 ||
    chunkOverlap > MAX_CHUNK_OVERLAP
  ) {
    throw new KnowledgeError(
      "CHUNK_CONFIG",
      `Chunk overlap must be an integer from 0 to ${MAX_CHUNK_OVERLAP} characters. The limit is character-based, not token-based.`,
    );
  }
  if (chunkOverlap >= chunkSize) {
    throw new KnowledgeError(
      "CHUNK_CONFIG",
      "Chunk overlap must be smaller than the chunk size.",
    );
  }
}

async function splitWithLangChain(
  text: string,
  config: ChunkConfig,
): Promise<string[]> {
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: config.chunkSize,
    chunkOverlap: config.chunkOverlap,
    lengthFunction: (value) => value.length,
    separators: ["\n\n", "\n", ". ", " ", ""],
  });
  return splitter.splitText(text);
}

export async function chunkDocumentText(
  text: string,
  config: ChunkConfig = DEFAULT_CHUNK_CONFIG,
  splitText: (text: string, config: ChunkConfig) => Promise<string[]> = splitWithLangChain,
): Promise<string[]> {
  assertChunkConfig(config);
  const normalized = text.trim();
  if (!normalized) {
    throw new KnowledgeError("DOCUMENT_EMPTY", "There is no usable text to chunk.");
  }

  const parts = await splitText(normalized, config);
  const chunks: string[] = [];
  for (const part of parts) {
    const chunk = part.trim();
    if (!chunk) continue;
    if (chunk.length > config.chunkSize) {
      throw new KnowledgeError(
        "CHUNK_CONFIG",
        `A chunk of ${chunk.length} characters exceeded the configured character limit of ${config.chunkSize}.`,
      );
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    throw new KnowledgeError("DOCUMENT_EMPTY", "Chunking produced no usable text.");
  }
  return chunks;
}
