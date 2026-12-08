/** Records stored with each dense vector. Values stay within Pinecone metadata types. */
export type KnowledgeMetadata = {
  sourceId: string;
  sourceDocument: string;
  sourceHash: string;
  chunkIndex: number;
  title: string;
  text: string;
  ingestedAt: string;
};

export type KnowledgeVector = {
  id: string;
  values: number[];
  metadata: KnowledgeMetadata;
};

export type SearchMatch = {
  id: string;
  score: number;
  metadata?: Record<string, string | number | boolean | string[]>;
};

export type KnowledgeWriter = {
  listIds(prefix: string): Promise<string[]>;
  upsert(records: KnowledgeVector[]): Promise<void>;
  deleteObsolete(input: {
    sourceId: string;
    keepHash: string;
    keepCount: number;
  }): Promise<number>;
};

export type KnowledgeSearcher = {
  search(input: {
    vector: number[];
    topK: number;
    namespace: string;
  }): Promise<SearchMatch[]>;
};

export type IngestionSummary = {
  sourceDocument: string;
  documentHash: string;
  action: "skipped" | "ingested";
  extractedCharacters: number | null;
  chunkCount: number | null;
  storedVectors: number;
  obsoleteVectorsRemoved: number;
  result:
    | "skipped-unchanged"
    | "stored"
    | "cleanup-retried"
    | "recovered-existing-vectors";
};

export type RetrievedChunk = {
  id: string;
  text: string;
  score: number;
  sourceId: string;
  sourceDocument: string;
  sourceHash: string;
  chunkIndex: number;
  title: string;
};

/** Retrieval only. This phase does not generate an answer. */
export type RetrievalResult = {
  question: string;
  topK: number;
  namespace: string;
  chunks: RetrievedChunk[];
};
