import { loadEnvConfig } from "@next/env";
import { join, resolve } from "node:path";
import {
  KNOWLEDGE_DOCUMENT_LABEL,
  KNOWLEDGE_SOURCE_ID,
  KNOWLEDGE_TITLE,
  readKnowledgeConfig,
  redactSecrets,
} from "../src/lib/knowledge/config";
import { chunkDocumentText } from "../src/lib/knowledge/chunker";
import { extractDocxText, readDocxFile } from "../src/lib/knowledge/document-extractor";
import { assertVectorDimensions, createEmbeddingClient } from "../src/lib/knowledge/embeddings";
import { formatIngestionSummary, ingestKnowledgeDocument } from "../src/lib/knowledge/ingestion";
import {
  createFileIngestionState,
  DEFAULT_INGESTION_STATE_PATH,
} from "../src/lib/knowledge/ingestion-state";
import {
  createKnowledgeVectorClient,
  createPineconeClient,
} from "../src/lib/knowledge/pinecone";

const root = join(__dirname, "..");
loadEnvConfig(root);

async function main(): Promise<void> {
  const config = readKnowledgeConfig();
  const secrets = [config.openaiApiKey, config.pineconeApiKey];
  try {
    const bytes = await readDocxFile(
      resolve(root, KNOWLEDGE_DOCUMENT_LABEL),
      KNOWLEDGE_DOCUMENT_LABEL,
    );
    const embeddings = createEmbeddingClient(config);
    const store = await createKnowledgeVectorClient(
      createPineconeClient(config.pineconeApiKey),
      config,
    );
    const summary = await ingestKnowledgeDocument(bytes, {
      sourceId: KNOWLEDGE_SOURCE_ID,
      sourceDocument: KNOWLEDGE_DOCUMENT_LABEL,
      title: KNOWLEDGE_TITLE,
      dimensions: config.embeddingDimensions,
      extractText: (file) => extractDocxText(file, KNOWLEDGE_DOCUMENT_LABEL),
      chunkText: (text) =>
        chunkDocumentText(text, {
          chunkSize: config.chunkSize,
          chunkOverlap: config.chunkOverlap,
        }),
      embedDocuments: async (texts) => {
        const vectors = await embeddings.embedDocuments(texts);
        assertVectorDimensions(vectors, config.embeddingDimensions);
        return vectors;
      },
      store,
      stateStore: createFileIngestionState(DEFAULT_INGESTION_STATE_PATH),
    });
    console.log(formatIngestionSummary(summary));
  } catch (error) {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : "Ingestion failed.";
    console.error(redactSecrets(text, secrets));
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.name : "Ingestion failed.");
  process.exitCode = 1;
});
