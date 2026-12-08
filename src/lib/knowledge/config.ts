import { KnowledgeError } from "@/lib/knowledge/errors";

/**
 * Provisional embedding settings. These are not the Phase 10 chat model.
 * The team lead still needs to confirm the company's approved embedding model.
 * Chunk limits below are character counts, not token counts.
 */
export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
export const DEFAULT_EMBEDDING_DIMENSIONS = 1536;

export const DEFAULT_PINECONE_INDEX = "cyl-company-knowledge-dev";
export const DEFAULT_PINECONE_NAMESPACE = "company-knowledge";
export const PINECONE_CLOUD = "aws";
export const PINECONE_REGION = "us-east-1";
export const PINECONE_METRIC = "cosine" as const;

export const KNOWLEDGE_SOURCE_ID = "company-knowledge";
export const KNOWLEDGE_DOCUMENT_LABEL = "knowledge/company-knowledge.docx";
export const KNOWLEDGE_TITLE = "company-knowledge";

export const DEFAULT_CHUNK_SIZE = 800;
export const DEFAULT_CHUNK_OVERLAP = 100;
export const MAX_CHUNK_SIZE = 1200;
export const MAX_CHUNK_OVERLAP = 200;

export const DEFAULT_TOP_K = 3;
export const MIN_TOP_K = 1;
export const MAX_TOP_K = 5;
/** Same visitor-message ceiling as the chat API. This module does not import that API. */
export const MAX_QUERY_LENGTH = 2000;

export type KnowledgeConfig = {
  openaiApiKey: string;
  embeddingModel: string;
  embeddingDimensions: number;
  pineconeApiKey: string;
  pineconeIndex: string;
  pineconeNamespace: string;
  chunkSize: number;
  chunkOverlap: number;
};

export type EnvSource = Record<string, string | undefined>;

function requiredEnv(env: EnvSource, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new KnowledgeError(
      "CONFIGURATION",
      `Missing ${name}. Add it to .env.local. Do not prefix it with NEXT_PUBLIC_.`,
    );
  }
  return value;
}

function readDimensions(env: EnvSource): number {
  const raw = env.OPENAI_EMBEDDING_DIMENSIONS?.trim();
  if (!raw) return DEFAULT_EMBEDDING_DIMENSIONS;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new KnowledgeError(
      "CONFIGURATION",
      "OPENAI_EMBEDDING_DIMENSIONS must be a positive integer. Vectors are not truncated or padded.",
    );
  }
  return Number(raw);
}

function readOptional(env: EnvSource, name: string, fallback: string): string {
  const value = env[name]?.trim();
  return value || fallback;
}

/** Read server-only knowledge settings. Does not log values. */
export function readKnowledgeConfig(env: EnvSource = process.env): KnowledgeConfig {
  return {
    openaiApiKey: requiredEnv(env, "OPENAI_API_KEY"),
    embeddingModel: readOptional(
      env,
      "OPENAI_EMBEDDING_MODEL",
      DEFAULT_EMBEDDING_MODEL,
    ),
    embeddingDimensions: readDimensions(env),
    pineconeApiKey: requiredEnv(env, "PINECONE_API_KEY"),
    pineconeIndex: readOptional(env, "PINECONE_INDEX", DEFAULT_PINECONE_INDEX),
    pineconeNamespace: readOptional(
      env,
      "PINECONE_NAMESPACE",
      DEFAULT_PINECONE_NAMESPACE,
    ),
    chunkSize: DEFAULT_CHUNK_SIZE,
    chunkOverlap: DEFAULT_CHUNK_OVERLAP,
  };
}

export function redactSecrets(text: string, secrets: string[]): string {
  return secrets.reduce((current, secret) => {
    if (!secret) return current;
    return current.split(secret).join("[redacted]");
  }, text);
}
