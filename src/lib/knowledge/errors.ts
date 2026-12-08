/** Server-side knowledge errors. Messages must not include credentials or document text. */

export const KNOWLEDGE_ERROR_CODES = [
  "CONFIGURATION",
  "DOCUMENT_MISSING",
  "DOCUMENT_INVALID",
  "DOCUMENT_EMPTY",
  "CHUNK_CONFIG",
  "EMBEDDING",
  "VECTOR_STORE",
  "QUERY_INVALID",
] as const;

export type KnowledgeErrorCode = (typeof KNOWLEDGE_ERROR_CODES)[number];

export class KnowledgeError extends Error {
  readonly code: KnowledgeErrorCode;

  constructor(code: KnowledgeErrorCode, message: string) {
    super(message);
    this.name = "KnowledgeError";
    this.code = code;
  }
}

/** Replace an external failure with a short message. The original message is omitted. */
export function wrapExternalError(
  error: unknown,
  code: "EMBEDDING" | "VECTOR_STORE",
  summary: string,
): KnowledgeError {
  if (error instanceof KnowledgeError) return error;
  const name = error instanceof Error ? error.name : "Error";
  return new KnowledgeError(code, `${summary} (${name}).`);
}
