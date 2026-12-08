import { OpenAIEmbeddings } from "@langchain/openai";
import type { KnowledgeConfig } from "@/lib/knowledge/config";
import { KnowledgeError } from "@/lib/knowledge/errors";

/** One attempt. A failed embedding request is not repeated. */
export const EMBEDDING_MAX_RETRIES = 0;

/** Same bound as the chat completion client. */
export const EMBEDDING_TIMEOUT_MS = 20_000;

/**
 * Embedding client for document chunks and visitor questions.
 * This is not a chat-completion client. The model is provisional until confirmed.
 * Newlines are preserved so the embedding matches the stored chunk text.
 */
export function createEmbeddingClient(config: KnowledgeConfig): OpenAIEmbeddings {
  return new OpenAIEmbeddings({
    apiKey: config.openaiApiKey,
    model: config.embeddingModel,
    dimensions: config.embeddingDimensions,
    stripNewLines: false,
    maxRetries: EMBEDDING_MAX_RETRIES,
    timeout: EMBEDDING_TIMEOUT_MS,
  });
}

/**
 * Reject a vector whose length differs from the configured dimension.
 * The vector is not truncated, padded, or otherwise reshaped.
 */
export function assertVectorDimensions(
  vectors: number[][],
  expectedDimensions: number,
): void {
  for (const vector of vectors) {
    if (vector.length !== expectedDimensions) {
      throw new KnowledgeError(
        "CONFIGURATION",
        `Embedding dimension ${vector.length} does not match OPENAI_EMBEDDING_DIMENSIONS=${expectedDimensions}. Vectors were not truncated or padded.`,
      );
    }
  }
}
