import { previewText } from "@/lib/knowledge/retrieval-eval";
import {
  scoreRetrieval,
  summarizeRetrieval,
  type RetrievalLabel,
  type RetrievalScore,
  type RetrievalSummary,
} from "@/lib/knowledge/retrieval-metrics";
import type { RetrievedChunk } from "@/lib/knowledge/types";

export const MEASURE_TOP_K = 5;
export const RUNTIME_TOP_K = 3;

export const MISSED_FACT_IDS = ["services-wording", "company-engineers", "company-projects"] as const;

export const CANDIDATE_REWRITES: Record<(typeof MISSED_FACT_IDS)[number], string> = {
  "services-wording": "What services does CodeYourLogic provide?",
  "company-engineers": "Published engineer count for CodeYourLogic",
  "company-projects": "CodeYourLogic published portfolio and featured work",
};

export type QueryComparison = "improved" | "worsened" | "unchanged" | "unavailable";

export type RankHit = {
  rank: number;
  id: string;
  chunkIndex: number;
  score: number;
  preview: string;
  relevant: boolean;
};

export type SupportingRankReport = {
  supportingIds: string[];
  found: Array<{ id: string; rank: number; inTop3: boolean; onlyRanks4To5: boolean }>;
  missing: string[];
  appearsInTop3: boolean;
  appearsOnlyAtRanks4To5: boolean;
};

export type MultiPartSpec = {
  id: string;
  question: string;
  parts: Array<{ id: string; label: string; relevantChunkIds: string[] }>;
  targetedQueries: [string, string];
};

export type PartCoverage = {
  id: string;
  label: string;
  covered: boolean;
  hitIds: string[];
};

export type DiversityNote = {
  adjacentPairs: Array<{ leftIndex: number; rightIndex: number; bothRelevant: boolean; neighborAddsNoRelevantInfo: boolean }>;
  overlappingPairs: number;
  bothRelevantAdjacent: boolean;
  wastedNeighbor: boolean;
  top3RelevantCount: number;
  estimatedTop3RelevantCount: number;
  estimatedCoverageGain: boolean;
  estimatedLostContinuation: boolean;
};

const HASH = "d0456dceecff66f4b7cc9b6e65be3eed9157e6025a9fa7c7ecc0a334ba1a8edc";

function chunkId(index: number): string {
  return `company-knowledge:${HASH}:${index}`;
}

/** Evaluation-only part labels. These do not change runtime retrieval. */
export const MULTI_PART_CASES: MultiPartSpec[] = [
  {
    id: "mixed-gateway",
    question: "How does a payment gateway work, and can your team build that?",
    parts: [
      { id: "concept", label: "how a payment gateway works", relevantChunkIds: [] },
      { id: "company", label: "whether the team can build that", relevantChunkIds: [chunkId(67), chunkId(68)] },
    ],
    targetedQueries: ["How does a payment gateway work?", "Do you integrate payment gateways?"],
  },
  {
    id: "mixed-web-tech",
    question: "Do you build websites, and which technologies do you use?",
    parts: [
      { id: "websites", label: "website development", relevantChunkIds: [chunkId(12)] },
      {
        id: "technologies",
        label: "technologies used",
        relevantChunkIds: [chunkId(11), chunkId(16), chunkId(127), chunkId(168)],
      },
    ],
    targetedQueries: ["Do you build websites?", "Which technologies do you use?"],
  },
  {
    id: "mixed-crm-cost",
    question: "How would you build a CRM, and what would it cost?",
    parts: [
      { id: "crm", label: "CRM build", relevantChunkIds: [chunkId(48), chunkId(64), chunkId(166)] },
      { id: "cost", label: "CRM cost", relevantChunkIds: [chunkId(158), chunkId(172)] },
    ],
    targetedQueries: ["Do you build custom CRM systems?", "How much does CRM development cost?"],
  },
];

export function scoreLabel(label: RetrievalLabel, retrievedChunkIds: readonly string[], k = RUNTIME_TOP_K): RetrievalScore {
  return scoreRetrieval({
    relevantChunkIds: label.relevantChunkIds,
    retrievedChunkIds,
    expectsSupport: label.expectsSupport,
    labelStatus: label.labelStatus,
    k,
  });
}

export function compareQueryScores(baseline: RetrievalScore, candidate: RetrievalScore | null): QueryComparison {
  if (!candidate || !baseline.labeled || !candidate.labeled) return "unavailable";
  if (!baseline.expectsSupport || !candidate.expectsSupport) {
    if (baseline.precisionAt3 === candidate.precisionAt3) return "unchanged";
    return (candidate.precisionAt3 ?? 0) > (baseline.precisionAt3 ?? 0) ? "improved" : "worsened";
  }
  const recallDelta = (candidate.recallAt3 ?? 0) - (baseline.recallAt3 ?? 0);
  if (recallDelta > 0) return "improved";
  if (recallDelta < 0) return "worsened";
  const precisionDelta = (candidate.precisionAt3 ?? 0) - (baseline.precisionAt3 ?? 0);
  if (precisionDelta > 0) return "improved";
  if (precisionDelta < 0) return "worsened";
  const mrrDelta = (candidate.reciprocalRank ?? 0) - (baseline.reciprocalRank ?? 0);
  if (mrrDelta > 0) return "improved";
  if (mrrDelta < 0) return "worsened";
  return "unchanged";
}

export function summarizeComparison(
  baseline: readonly RetrievalScore[],
  candidate: readonly (RetrievalScore | null)[],
  extras: {
    baselineRelevantScores?: readonly number[];
    baselineIrrelevantScores?: readonly number[];
    candidateRelevantScores?: readonly number[];
    candidateIrrelevantScores?: readonly number[];
  } = {},
): {
  baseline: RetrievalSummary;
  pairedBaseline: RetrievalSummary | null;
  candidate: RetrievalSummary | null;
  improved: number;
  worsened: number;
  unchanged: number;
  unavailable: number;
} {
  const pairedBaseline: RetrievalScore[] = [];
  const available: RetrievalScore[] = [];
  const counts = { improved: 0, worsened: 0, unchanged: 0, unavailable: 0 };
  for (let index = 0; index < baseline.length; index += 1) {
    const next = candidate[index] ?? null;
    counts[compareQueryScores(baseline[index]!, next)] += 1;
    if (!next) continue;
    pairedBaseline.push(baseline[index]!);
    available.push(next);
  }
  return {
    baseline: summarizeRetrieval(baseline, {
      relevantScores: extras.baselineRelevantScores,
      irrelevantScores: extras.baselineIrrelevantScores,
    }),
    pairedBaseline: pairedBaseline.length > 0 ? summarizeRetrieval(pairedBaseline) : null,
    candidate:
      available.length > 0
        ? summarizeRetrieval(available, {
            relevantScores: extras.candidateRelevantScores,
            irrelevantScores: extras.candidateIrrelevantScores,
          })
        : null,
    ...counts,
  };
}

export function rankHits(chunks: readonly RetrievedChunk[], relevantChunkIds: readonly string[]): RankHit[] {
  const relevant = new Set(relevantChunkIds);
  return chunks.map((chunk, index) => ({
    rank: index + 1,
    id: chunk.id,
    chunkIndex: chunk.chunkIndex,
    score: chunk.score,
    preview: previewText(chunk.text),
    relevant: relevant.has(chunk.id),
  }));
}

export function supportingRankReport(
  chunks: readonly RetrievedChunk[],
  relevantChunkIds: readonly string[],
): SupportingRankReport {
  const ranks = new Map(chunks.map((chunk, index) => [chunk.id, index + 1]));
  const found = relevantChunkIds
    .filter((id) => ranks.has(id))
    .map((id) => {
      const rank = ranks.get(id) ?? 0;
      return { id, rank, inTop3: rank > 0 && rank <= 3, onlyRanks4To5: rank >= 4 && rank <= 5 };
    });
  const missing = relevantChunkIds.filter((id) => !ranks.has(id));
  return {
    supportingIds: [...relevantChunkIds],
    found,
    missing,
    appearsInTop3: found.some((item) => item.inTop3),
    appearsOnlyAtRanks4To5: found.length > 0 && found.every((item) => item.onlyRanks4To5),
  };
}

export function mergeRetrievedById(groups: readonly (readonly RetrievedChunk[])[]): RetrievedChunk[] {
  const seen = new Set<string>();
  const merged: RetrievedChunk[] = [];
  for (const group of groups) {
    for (const chunk of group) {
      if (!chunk.id || seen.has(chunk.id)) continue;
      seen.add(chunk.id);
      merged.push(chunk);
    }
  }
  return merged;
}

export function partCoverage(
  parts: MultiPartSpec["parts"],
  retrievedChunkIds: readonly string[],
): PartCoverage[] {
  const retrieved = new Set(retrievedChunkIds);
  return parts.map((part) => {
    const hitIds = part.relevantChunkIds.filter((id) => retrieved.has(id));
    return {
      id: part.id,
      label: part.label,
      covered: part.relevantChunkIds.length === 0 ? false : hitIds.length > 0,
      hitIds,
    };
  });
}

export function coverageCount(parts: readonly PartCoverage[]): number {
  return parts.filter((part) => part.covered).length;
}

function adjacent(left: RetrievedChunk, right: RetrievedChunk): boolean {
  return left.sourceHash === right.sourceHash && Math.abs(left.chunkIndex - right.chunkIndex) === 1;
}

function overlapping(left: RetrievedChunk, right: RetrievedChunk): boolean {
  const a = left.text.replace(/\s+/g, " ").trim();
  const b = right.text.replace(/\s+/g, " ").trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const window = Math.min(40, a.length, b.length);
  return b.includes(a.slice(-window)) || a.includes(b.slice(0, window));
}

/**
 * Estimate a three-excerpt pick from ranks 1-5.
 * Adjacent relevant continuation is kept. A non-relevant neighbor is skipped.
 * This is a measurement estimate, not a runtime selector.
 */
export function estimateDistinctSelection(
  chunks: readonly RetrievedChunk[],
  relevantChunkIds: readonly string[],
): { selected: RetrievedChunk[]; notes: DiversityNote } {
  const relevant = new Set(relevantChunkIds);
  const selected: RetrievedChunk[] = [];
  const adjacentPairs: DiversityNote["adjacentPairs"] = [];
  let overlappingPairs = 0;

  for (let index = 1; index < chunks.length; index += 1) {
    const previous = chunks[index - 1]!;
    const current = chunks[index]!;
    if (adjacent(previous, current)) {
      const bothRelevant = relevant.has(previous.id) && relevant.has(current.id);
      adjacentPairs.push({
        leftIndex: previous.chunkIndex,
        rightIndex: current.chunkIndex,
        bothRelevant,
        neighborAddsNoRelevantInfo: !relevant.has(current.id),
      });
    }
    if (overlapping(previous, current)) overlappingPairs += 1;
  }

  const skipped = new Set<string>();
  for (let index = 1; index < chunks.length; index += 1) {
    const previous = chunks[index - 1]!;
    const chunk = chunks[index]!;
    if (adjacent(previous, chunk) && !relevant.has(chunk.id)) skipped.add(chunk.id);
  }
  for (const chunk of chunks) {
    if (selected.length >= RUNTIME_TOP_K) break;
    if (relevant.has(chunk.id)) selected.push(chunk);
  }
  for (const chunk of chunks) {
    if (selected.length >= RUNTIME_TOP_K) break;
    if (skipped.has(chunk.id) || selected.some((item) => item.id === chunk.id)) continue;
    selected.push(chunk);
  }
  for (const chunk of chunks) {
    if (selected.length >= RUNTIME_TOP_K) break;
    if (!selected.some((item) => item.id === chunk.id)) selected.push(chunk);
  }

  const top3 = chunks.slice(0, RUNTIME_TOP_K);
  const top3RelevantCount = top3.filter((chunk) => relevant.has(chunk.id)).length;
  const estimatedTop3RelevantCount = selected.filter((chunk) => relevant.has(chunk.id)).length;
  const keptContinuation = adjacentPairs
    .filter((pair) => pair.bothRelevant)
    .every((pair) => selected.some((chunk) => chunk.chunkIndex === pair.leftIndex) && selected.some((chunk) => chunk.chunkIndex === pair.rightIndex));

  return {
    selected,
    notes: {
      adjacentPairs,
      overlappingPairs,
      bothRelevantAdjacent: adjacentPairs.some((pair) => pair.bothRelevant),
      wastedNeighbor: adjacentPairs.some((pair) => pair.neighborAddsNoRelevantInfo),
      top3RelevantCount,
      estimatedTop3RelevantCount,
      estimatedCoverageGain: estimatedTop3RelevantCount > top3RelevantCount,
      estimatedLostContinuation: adjacentPairs.some((pair) => pair.bothRelevant) && !keptContinuation,
    },
  };
}

export function plannerQueryUnavailable(input: {
  needsKnowledge: boolean;
  searchQuery: string | null;
  plannerAvailable: boolean;
}): boolean {
  return !input.plannerAvailable || !input.needsKnowledge || !input.searchQuery;
}
