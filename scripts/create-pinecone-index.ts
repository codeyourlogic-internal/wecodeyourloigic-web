/**
 * Manually create the development Pinecone index.
 * Do not run this from the Next.js build or from application startup.
 * Do not run it until the team lead confirms the embedding model and
 * PINECONE_API_KEY is set in .env.local.
 * An existing index is inspected and left in place. It is never deleted.
 */
import { loadEnvConfig } from "@next/env";
import { Errors } from "@pinecone-database/pinecone";
import { join } from "node:path";
import { readKnowledgeConfig, redactSecrets } from "../src/lib/knowledge/config";
import {
  assertIndexCompatible,
  buildVectorIndexCreateOptions,
  createPineconeClient,
} from "../src/lib/knowledge/pinecone";

const root = join(__dirname, "..");
loadEnvConfig(root);

function failureText(error: unknown, secrets: string[]): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : "Index setup failed.";
  return redactSecrets(text, secrets);
}

async function main(): Promise<void> {
  const config = readKnowledgeConfig();
  const secrets = [config.openaiApiKey, config.pineconeApiKey];
  const client = createPineconeClient(config.pineconeApiKey);

  try {
    const existing = await client.describeIndex(config.pineconeIndex);
    assertIndexCompatible(existing, config.embeddingDimensions);
    console.log(
      `Index ${config.pineconeIndex} already exists and matches the Vectors API, ${config.embeddingDimensions} dimensions, cosine, AWS, and us-east-1. It was left unchanged.`,
    );
    return;
  } catch (error) {
    if (!(error instanceof Errors.PineconeNotFoundError)) {
      console.error(failureText(error, secrets));
      process.exitCode = 1;
      return;
    }
  }

  try {
    await client.createIndex(buildVectorIndexCreateOptions(config));
    console.log(
      `Created Vectors API index ${config.pineconeIndex} (${config.embeddingDimensions} dimensions, cosine, AWS us-east-1).`,
    );
  } catch (error) {
    console.error(failureText(error, secrets));
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.name : "Index setup failed.");
  process.exitCode = 1;
});
