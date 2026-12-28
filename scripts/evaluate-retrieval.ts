import { loadEnvConfig } from "@next/env";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { classifyIndexShape, deriveDimension, deriveMetric } from "@pinecone-database/pinecone";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createChatModel } from "../src/lib/chat/chat-model";
import { readChatModelConfig } from "../src/lib/chat/model-config";
import {
  parsePlannerDecision,
  planVisitorTurn,
  PLANNER_SYSTEM,
  plannerUser,
  type PlannerDecision,
} from "../src/lib/chat/planner";
import { chunkDocumentText } from "../src/lib/knowledge/chunker";
import {
  KNOWLEDGE_DOCUMENT_LABEL,
  KNOWLEDGE_SOURCE_ID,
  readKnowledgeConfig,
} from "../src/lib/knowledge/config";
import { extractDocxText, readDocxFile } from "../src/lib/knowledge/document-extractor";
import { createEmbeddingClient } from "../src/lib/knowledge/embeddings";
import { readIngestionState, DEFAULT_INGESTION_STATE_PATH } from "../src/lib/knowledge/ingestion-state";
import { createKnowledgeVectorClient, createPineconeClient } from "../src/lib/knowledge/pinecone";
import {
  checkConfiguredCompatibility,
  collectScoreBuckets,
  compareKnowledgeSource,
  observeRetrieval,
  observationHasOverlap,
  parseRetrievalLabels,
  remoteVectorsMatchSource,
} from "../src/lib/knowledge/retrieval-eval";
import {
  CANDIDATE_REWRITES,
  compareQueryScores,
  coverageCount,
  estimateDistinctSelection,
  MEASURE_TOP_K,
  mergeRetrievedById,
  MISSED_FACT_IDS,
  MULTI_PART_CASES,
  partCoverage,
  plannerQueryUnavailable,
  rankHits,
  RUNTIME_TOP_K,
  scoreLabel,
  summarizeComparison,
  supportingRankReport,
} from "../src/lib/knowledge/retrieval-measure";
import { scoreRetrieval, summarizeRetrieval, type RetrievalLabel, type RetrievalScore } from "../src/lib/knowledge/retrieval-metrics";
import { retrieveKnowledge } from "../src/lib/knowledge/retriever";
import type { RetrievedChunk } from "../src/lib/knowledge/types";

/**
 * Opt-in retrieval check. It embeds the labeled questions and queries Pinecone.
 * Default mode is the Phase 4A raw-question top-3 baseline.
 * RETRIEVAL_MEASURE=1 adds planner-query, rank 1-5, rewrite, multi-part, and
 * diversity measurements. Runtime topK, planner prompts, and the index stay unchanged.
 * Unlabeled questions are printed for review and excluded from quality averages.
 */
loadEnvConfig(resolve(__dirname, ".."));

type RetrieveFn = (question: string, topK: number) => Promise<RetrievedChunk[]>;

async function main(): Promise<void> {
  if (process.env.RETRIEVAL_EVAL !== "1") {
    console.error("Refusing to run. Set RETRIEVAL_EVAL=1 to query Pinecone. This script does not call the chat model.");
    process.exitCode = 1;
    return;
  }

  const root = resolve(__dirname, "..");
  const labelPath = resolve(root, process.env.RETRIEVAL_LABELS ?? "src/lib/knowledge/retrieval-labels.json");
  const labels = parseRetrievalLabels(JSON.parse(readFileSync(labelPath, "utf8")));
  const config = readKnowledgeConfig();
  const documentBytes = await readDocxFile(resolve(root, KNOWLEDGE_DOCUMENT_LABEL), KNOWLEDGE_DOCUMENT_LABEL);
  const extracted = await extractDocxText(documentBytes, KNOWLEDGE_DOCUMENT_LABEL);
  const localChunks = await chunkDocumentText(extracted);
  const state = await readIngestionState(DEFAULT_INGESTION_STATE_PATH);
  const source = compareKnowledgeSource({
    documentBytes,
    state,
    localChunkCount: localChunks.length,
  });
  const compatibility = checkConfiguredCompatibility(config);

  const embeddings = createEmbeddingClient(config);
  const pinecone = createPineconeClient(config.pineconeApiKey);
  const description = await pinecone.describeIndex(config.pineconeIndex);
  const dimension = deriveDimension(description);
  const metric = deriveMetric(description);
  const liveIndex = {
    name: description.name,
    shape: classifyIndexShape(description),
    dimension: dimension.outcome === "value" ? dimension.value : null,
    metric: metric.outcome === "value" ? metric.value : null,
  };
  const searcher = await createKnowledgeVectorClient(pinecone, config);
  const remoteIds = await searcher.listIds(`${KNOWLEDGE_SOURCE_ID}:`);
  const remote = remoteVectorsMatchSource({
    ids: remoteIds,
    sourceHash: source.documentHash,
    expectedCount: localChunks.length,
  });

  const measure = process.env.RETRIEVAL_MEASURE === "1";
  console.log(
    JSON.stringify({
      source,
      compatibility,
      liveIndex,
      remoteVectors: remote,
      readOnly: true,
      runtimeTopK: RUNTIME_TOP_K,
      measureRanks: measure ? MEASURE_TOP_K : RUNTIME_TOP_K,
    }),
  );

  const retrieve: RetrieveFn = async (question, topK) => {
    const result = await retrieveKnowledge(
      question,
      {
        namespace: config.pineconeNamespace,
        dimensions: config.embeddingDimensions,
        embedQuery: (text) => embeddings.embedQuery(text),
        searcher,
      },
      { topK },
    );
    return result.chunks;
  };

  if (!measure) {
    await runBaseline(labels.cases, retrieve);
    return;
  }

  await runMeasurement(labels.cases, retrieve);
}

async function runBaseline(cases: RetrievalLabel[], retrieve: RetrieveFn): Promise<void> {
  const scores = [];
  const overlapFlags: boolean[] = [];
  const relevantScores: number[] = [];
  const irrelevantScores: number[] = [];
  const unlabeledScores: number[] = [];
  let failed = false;

  for (const label of cases) {
    try {
      const chunks = await retrieve(label.question, RUNTIME_TOP_K);
      const retrieved = chunks.map((chunk) => chunk.id);
      const score = scoreRetrieval({
        relevantChunkIds: label.relevantChunkIds,
        retrievedChunkIds: retrieved,
        expectsSupport: label.expectsSupport,
        labelStatus: label.labelStatus,
      });
      const observation = observeRetrieval({
        id: label.id,
        question: label.question,
        searchQuery: label.question,
        chunks,
        relevantChunkIds: label.relevantChunkIds,
        labeled: score.labeled,
      });
      scores.push(score);
      overlapFlags.push(observationHasOverlap(observation));
      const buckets = collectScoreBuckets(observation, score.labeled);
      relevantScores.push(...buckets.relevant);
      irrelevantScores.push(...buckets.irrelevant);
      unlabeledScores.push(...buckets.unlabeled);
      console.log(
        JSON.stringify({
          id: label.id,
          category: label.category ?? null,
          labeled: score.labeled,
          expectsSupport: score.expectsSupport,
          precisionAt3: score.precisionAt3,
          recallAt3: score.recallAt3,
          reciprocalRank: score.reciprocalRank,
          weakResult: score.weakResult,
          observation,
        }),
      );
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

  const summary = summarizeRetrieval(scores, {
    overlapFlags,
    relevantScores,
    irrelevantScores,
    unlabeledScores,
  });
  console.log(JSON.stringify({ summary, labelsComplete: summary.unlabeledCount === 0 }));
}

async function runMeasurement(cases: RetrievalLabel[], retrieve: RetrieveFn): Promise<void> {
  const plannerState = await createEvalPlanner();
  const rawScores: RetrievalScore[] = [];
  const plannerScores: Array<RetrievalScore | null> = [];
  const rawScoreBuckets = { relevant: [] as number[], irrelevant: [] as number[], unlabeled: [] as number[] };
  const plannerScoreBuckets = { relevant: [] as number[], irrelevant: [] as number[], unlabeled: [] as number[] };
  const byId = new Map(cases.map((item) => [item.id, item]));
  let failed = false;

  for (const label of cases) {
    try {
      const rawChunks = await retrieve(label.question, RUNTIME_TOP_K);
      const rawScore = scoreLabel(label, rawChunks.map((chunk) => chunk.id));
      const rawObservation = observeRetrieval({
        id: label.id,
        question: label.question,
        searchQuery: label.question,
        chunks: rawChunks,
        relevantChunkIds: label.relevantChunkIds,
        labeled: rawScore.labeled,
      });
      rawScores.push(rawScore);
      pushBuckets(rawScoreBuckets, rawObservation, rawScore.labeled);

      const planned = await plannerState.plan(label.question);
      const unavailable = plannerQueryUnavailable({
        needsKnowledge: planned.decision?.needsKnowledge === true,
        searchQuery: planned.decision?.searchQuery ?? null,
        plannerAvailable: planned.available,
      });
      let plannerScore: RetrievalScore | null = null;
      let plannerObservation = null;
      if (!unavailable && planned.decision?.searchQuery) {
        const plannerChunks = await retrieve(planned.decision.searchQuery, RUNTIME_TOP_K);
        plannerScore = scoreLabel(label, plannerChunks.map((chunk) => chunk.id));
        plannerObservation = observeRetrieval({
          id: label.id,
          question: label.question,
          searchQuery: planned.decision.searchQuery,
          chunks: plannerChunks,
          relevantChunkIds: label.relevantChunkIds,
          labeled: plannerScore.labeled,
        });
        pushBuckets(plannerScoreBuckets, plannerObservation, plannerScore.labeled);
      }
      plannerScores.push(plannerScore);
      console.log(
        JSON.stringify({
          id: label.id,
          category: label.category ?? null,
          raw: { score: rawScore, observation: rawObservation },
          planner: {
            available: planned.available,
            source: planned.source,
            error: planned.error,
            decision: planned.decision,
            unavailable,
            score: plannerScore,
            comparison: compareQueryScores(rawScore, plannerScore),
            observation: plannerObservation,
          },
        }),
      );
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

  const comparison = summarizeComparison(rawScores, plannerScores, {
    baselineRelevantScores: rawScoreBuckets.relevant,
    baselineIrrelevantScores: rawScoreBuckets.irrelevant,
    candidateRelevantScores: plannerScoreBuckets.relevant,
    candidateIrrelevantScores: plannerScoreBuckets.irrelevant,
  });
  console.log(
    JSON.stringify({
      baseline: summarizeRetrieval(rawScores, {
        relevantScores: rawScoreBuckets.relevant,
        irrelevantScores: rawScoreBuckets.irrelevant,
        unlabeledScores: rawScoreBuckets.unlabeled,
      }),
      planner: comparison,
      plannerAvailable: plannerState.available,
      plannerLimitation: plannerState.limitation,
    }),
  );

  for (const id of MISSED_FACT_IDS) {
    const label = byId.get(id);
    if (!label) continue;
    try {
      const rawTop5 = await retrieve(label.question, MEASURE_TOP_K);
      const rewrite = CANDIDATE_REWRITES[id];
      const rewriteChunks = await retrieve(rewrite, RUNTIME_TOP_K);
      const rewriteTop5 = await retrieve(rewrite, MEASURE_TOP_K);
      console.log(
        JSON.stringify({
          missedFact: id,
          question: label.question,
          rawTop5: rankHits(rawTop5, label.relevantChunkIds),
          rawSupport: supportingRankReport(rawTop5, label.relevantChunkIds),
          candidateRewrite: rewrite,
          rewriteTop3: rankHits(rewriteChunks, label.relevantChunkIds),
          rewriteScore: scoreLabel(label, rewriteChunks.map((chunk) => chunk.id)),
          rewriteTop5: rankHits(rewriteTop5, label.relevantChunkIds),
          rewriteSupport: supportingRankReport(rewriteTop5, label.relevantChunkIds),
        }),
      );
    } catch (error) {
      const name = error instanceof Error ? error.name : "NonError";
      console.error(JSON.stringify({ missedFact: id, error: name, candidateQueryFailed: true }));
    }
  }

  for (const spec of MULTI_PART_CASES) {
    const label = byId.get(spec.id);
    if (!label) continue;
    try {
      const single = await retrieve(spec.question, RUNTIME_TOP_K);
      const first = await retrieve(spec.targetedQueries[0], RUNTIME_TOP_K);
      const second = await retrieve(spec.targetedQueries[1], RUNTIME_TOP_K);
      const merged = mergeRetrievedById([first, second]);
      const mergedTop3 = merged.slice(0, RUNTIME_TOP_K);
      const singleParts = partCoverage(spec.parts, single.map((chunk) => chunk.id));
      const mergedParts = partCoverage(spec.parts, merged.map((chunk) => chunk.id));
      const mergedTop3Parts = partCoverage(spec.parts, mergedTop3.map((chunk) => chunk.id));
      console.log(
        JSON.stringify({
          multiPart: spec.id,
          question: spec.question,
          singleTop3: rankHits(single, label.relevantChunkIds),
          singleCoverage: singleParts,
          targetedQueries: spec.targetedQueries,
          targetedTop3: [rankHits(first, label.relevantChunkIds), rankHits(second, label.relevantChunkIds)],
          mergedIds: merged.map((chunk) => chunk.id),
          mergedCoverage: mergedParts,
          mergedTop3Coverage: mergedTop3Parts,
          singleCoveredParts: coverageCount(singleParts),
          mergedCoveredParts: coverageCount(mergedParts),
          mergedTop3CoveredParts: coverageCount(mergedTop3Parts),
          coversMoreParts: coverageCount(mergedParts) > coverageCount(singleParts),
        }),
      );
    } catch (error) {
      const name = error instanceof Error ? error.name : "NonError";
      console.error(JSON.stringify({ multiPart: spec.id, error: name, candidateQueryFailed: true }));
    }
  }

  const diversityIds = new Set<string>(MISSED_FACT_IDS);
  for (const label of cases) {
    try {
      const top5 = await retrieve(label.question, MEASURE_TOP_K);
      const observation = observeRetrieval({
        id: label.id,
        question: label.question,
        chunks: top5,
        relevantChunkIds: label.relevantChunkIds,
        labeled: true,
      });
      if (observationHasOverlap(observation) || diversityIds.has(label.id)) {
        const estimate = estimateDistinctSelection(top5, label.relevantChunkIds);
        console.log(
          JSON.stringify({
            diversity: label.id,
            question: label.question,
            top5: rankHits(top5, label.relevantChunkIds),
            overlap: observation.overlap,
            notes: estimate.notes,
            estimatedSelectedIds: estimate.selected.map((chunk) => chunk.id),
          }),
        );
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : "NonError";
      console.error(JSON.stringify({ diversity: label.id, error: name }));
    }
  }
}

function pushBuckets(
  buckets: { relevant: number[]; irrelevant: number[]; unlabeled: number[] },
  observation: ReturnType<typeof observeRetrieval>,
  labeled: boolean,
): void {
  const collected = collectScoreBuckets(observation, labeled);
  buckets.relevant.push(...collected.relevant);
  buckets.irrelevant.push(...collected.irrelevant);
  buckets.unlabeled.push(...collected.unlabeled);
}

async function createEvalPlanner(): Promise<{
  available: boolean;
  limitation: string | null;
  plan: (question: string) => Promise<{
    available: boolean;
    source: "model" | "local_fallback" | "unavailable";
    error: string | null;
    decision: PlannerDecision | null;
  }>;
}> {
  try {
    const chat = readChatModelConfig();
    const model = createChatModel(chat);
    return {
      available: true,
      limitation: null,
      async plan(question: string) {
        const input = { message: question, history: [], leadPhase: null, historyUnavailable: false };
        let modelParsed = false;
        const decision = await planVisitorTurn(input, async (safe) => {
          const response = await model.invoke([
            new SystemMessage({ content: PLANNER_SYSTEM }),
            new HumanMessage({ content: plannerUser(safe) }),
          ]);
          const content = typeof response.content === "string" ? response.content : "";
          modelParsed = parsePlannerDecision(content, safe) !== null;
          return content;
        });
        return {
          available: true,
          source: modelParsed ? "model" : "local_fallback",
          error: modelParsed ? null : "planner_model_unparsed",
          decision,
        };
      },
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : "NonError";
    return {
      available: false,
      limitation: `Live planner calls unavailable: ${name}`,
      async plan() {
        return { available: false, source: "unavailable", error: name, decision: null };
      },
    };
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.name : "Retrieval evaluation failed.");
  process.exitCode = 1;
});
