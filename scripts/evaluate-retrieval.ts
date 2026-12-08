import { loadEnvConfig } from "@next/env";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readKnowledgeConfig } from "../src/lib/knowledge/config";
import { createEmbeddingClient } from "../src/lib/knowledge/embeddings";
import { createKnowledgeVectorClient, createPineconeClient } from "../src/lib/knowledge/pinecone";
import { scoreRetrieval, summarizeRetrieval, type RetrievalLabel } from "../src/lib/knowledge/retrieval-metrics";
import { retrieveKnowledge } from "../src/lib/knowledge/retriever";

/**
 * Opt-in retrieval check. It embeds the labeled questions and queries Pinecone.
 * It does not call the chat model and it does not send email.
 * Unlabeled questions are printed but excluded from Recall@3 and MRR.
 */
loadEnvConfig(resolve(__dirname, ".."));

function readLabels(path: string): RetrievalLabel[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { cases?: RetrievalLabel[] };
  if (!Array.isArray(parsed.cases)) return [];
  return parsed.cases.filter((item) => item && typeof item.question === "string" && typeof item.id === "string");
}

async function main(): Promise<void> {
  if (process.env.RETRIEVAL_EVAL !== "1") {
    console.error("Refusing to run. Set RETRIEVAL_EVAL=1 to query Pinecone. This script does not call the chat model.");
    process.exitCode = 1;
    return;
  }
  const labelPath = resolve(process.cwd(), process.env.RETRIEVAL_LABELS ?? "src/lib/knowledge/retrieval-labels.template.json");
  const labels = readLabels(labelPath);
  const config = readKnowledgeConfig();
  const embeddings = createEmbeddingClient(config);
  const searcher = await createKnowledgeVectorClient(createPineconeClient(config.pineconeApiKey), config);
  const scores = [];
  let failed = false;
  for (const label of labels) {
    try {
      const result = await retrieveKnowledge(label.question, {
        namespace: config.pineconeNamespace,
        dimensions: config.embeddingDimensions,
        embedQuery: (text) => embeddings.embedQuery(text),
        searcher,
      });
      const retrieved = result.chunks.map((chunk) => chunk.id);
      const score = scoreRetrieval({ relevantChunkIds: label.relevantChunkIds, retrievedChunkIds: retrieved });
      scores.push(score);
      console.log(JSON.stringify({
        id: label.id,
        labeled: score.labeled,
        recallAt3: score.recallAt3,
        reciprocalRank: score.reciprocalRank,
        retrievedChunkIds: retrieved,
      }));
    } catch (error) {
      failed = true;
      const name = error instanceof Error ? error.name : "NonError";
      console.error(JSON.stringify({ id: label.id, error: name }));
    }
  }
  if (failed) {
    console.error(JSON.stringify({ metrics: "withheld", reason: "retrieval_error" }));
    process.exitCode = 1;
    return;
  }
  const summary = summarizeRetrieval(scores);
  console.log(JSON.stringify({
    labeledCount: summary.labeledCount,
    unlabeledCount: summary.unlabeledCount,
    recallAt3: summary.recallAt3,
    mrr: summary.mrr,
  }));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.name : "Retrieval evaluation failed.");
  process.exitCode = 1;
});
