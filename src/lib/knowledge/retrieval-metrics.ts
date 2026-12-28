export type RetrievalLabelStatus = "unlabeled" | "labeled";

export type RetrievalLabel = {
  id: string;
  question: string;
  category?: string;
  /**
   * False when the approved document has no supporting information.
   * Empty relevantChunkIds then means a reviewed no-support question, not an unlabeled one.
   */
  expectsSupport?: boolean;
  labelStatus?: RetrievalLabelStatus;
  /** Empty means the question is not labeled yet and must not count as a miss. */
  relevantChunkIds: readonly string[];
};

export type RetrievalScore = {
  labeled: boolean;
  expectsSupport: boolean;
  precisionAt3: number | null;
  recallAt3: number | null;
  reciprocalRank: number | null;
  weakResult: boolean | null;
  irrelevantHit: boolean | null;
};

export type ScoreDistribution = {
  count: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  median: number | null;
};

export type RetrievalSummary = {
  labeledCount: number;
  unlabeledCount: number;
  supportLabeledCount: number;
  noSupportLabeledCount: number;
  precisionAt3: number | null;
  recallAt3: number | null;
  mrr: number | null;
  weakResultRate: number | null;
  noSupportReturnedRate: number | null;
  overlapRate: number | null;
  relevantScores: ScoreDistribution;
  irrelevantScores: ScoreDistribution;
  unlabeledScores: ScoreDistribution;
};

function cleanIds(ids: readonly string[] | null | undefined): string[] | null {
  if (!ids) return null;
  const cleaned = ids.map((id) => id.trim()).filter((id) => id.length > 0);
  return cleaned.length > 0 ? [...new Set(cleaned)] : null;
}

function uniqueInOrder(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    const value = id.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function isLabeled(label: Pick<RetrievalLabel, "relevantChunkIds" | "labelStatus" | "expectsSupport">): boolean {
  if (label.labelStatus === "unlabeled") return false;
  if (label.labelStatus === "labeled") return true;
  return cleanIds(label.relevantChunkIds) !== null;
}

function expectsSupport(label: Pick<RetrievalLabel, "relevantChunkIds" | "expectsSupport" | "labelStatus">): boolean {
  if (label.expectsSupport === false) return false;
  if (label.expectsSupport === true) return true;
  return cleanIds(label.relevantChunkIds) !== null;
}

/** Recall@3 and reciprocal rank. Unlabeled input returns null scores, not zero. */
export function scoreRetrieval(input: {
  relevantChunkIds?: readonly string[] | null;
  retrievedChunkIds: readonly string[];
  k?: number;
  expectsSupport?: boolean;
  labelStatus?: RetrievalLabelStatus;
}): RetrievalScore {
  const labeled = isLabeled({
    relevantChunkIds: input.relevantChunkIds ?? [],
    labelStatus: input.labelStatus,
    expectsSupport: input.expectsSupport,
  });
  const support = expectsSupport({
    relevantChunkIds: input.relevantChunkIds ?? [],
    expectsSupport: input.expectsSupport,
    labelStatus: input.labelStatus,
  });
  if (!labeled) {
    return {
      labeled: false,
      expectsSupport: support,
      precisionAt3: null,
      recallAt3: null,
      reciprocalRank: null,
      weakResult: null,
      irrelevantHit: null,
    };
  }

  const k = input.k ?? 3;
  const retrieved = uniqueInOrder(input.retrievedChunkIds).slice(0, k);
  if (!support) {
    return {
      labeled: true,
      expectsSupport: false,
      precisionAt3: retrieved.length === 0 ? 1 : 0,
      recallAt3: null,
      reciprocalRank: null,
      weakResult: null,
      irrelevantHit: retrieved.length > 0,
    };
  }

  const relevant = cleanIds(input.relevantChunkIds) ?? [];
  const relevantSet = new Set(relevant);
  let hits = 0;
  let reciprocalRank = 0;
  for (let index = 0; index < retrieved.length; index += 1) {
    if (!relevantSet.has(retrieved[index] ?? "")) continue;
    hits += 1;
    if (reciprocalRank === 0) reciprocalRank = 1 / (index + 1);
  }
  return {
    labeled: true,
    expectsSupport: true,
    precisionAt3: hits / k,
    recallAt3: relevant.length === 0 ? 0 : hits / relevant.length,
    reciprocalRank,
    weakResult: hits === 0,
    irrelevantHit: retrieved.some((id) => !relevantSet.has(id)),
  };
}

export function scoreDistribution(values: readonly number[]): ScoreDistribution {
  const scores = values.filter((value) => Number.isFinite(value)).slice().sort((left, right) => left - right);
  if (scores.length === 0) {
    return { count: 0, min: null, max: null, mean: null, median: null };
  }
  const mid = Math.floor(scores.length / 2);
  const median = scores.length % 2 === 0 ? ((scores[mid - 1] ?? 0) + (scores[mid] ?? 0)) / 2 : (scores[mid] ?? 0);
  const mean = scores.reduce((sum, value) => sum + value, 0) / scores.length;
  return {
    count: scores.length,
    min: scores[0] ?? null,
    max: scores[scores.length - 1] ?? null,
    mean,
    median,
  };
}

export function summarizeRetrieval(
  scores: readonly RetrievalScore[],
  extras: {
    overlapFlags?: readonly boolean[];
    relevantScores?: readonly number[];
    irrelevantScores?: readonly number[];
    unlabeledScores?: readonly number[];
  } = {},
): RetrievalSummary {
  const labeled = scores.filter((score) => score.labeled);
  const support = labeled.filter(
    (score) => score.expectsSupport && score.precisionAt3 !== null && score.recallAt3 !== null && score.reciprocalRank !== null,
  );
  const noSupport = labeled.filter((score) => !score.expectsSupport);
  const overlapFlags = extras.overlapFlags ?? [];
  const overlapRate =
    overlapFlags.length === 0 ? null : overlapFlags.filter(Boolean).length / overlapFlags.length;

  if (labeled.length === 0) {
    return {
      labeledCount: 0,
      unlabeledCount: scores.length,
      supportLabeledCount: 0,
      noSupportLabeledCount: 0,
      precisionAt3: null,
      recallAt3: null,
      mrr: null,
      weakResultRate: null,
      noSupportReturnedRate: null,
      overlapRate,
      relevantScores: scoreDistribution(extras.relevantScores ?? []),
      irrelevantScores: scoreDistribution(extras.irrelevantScores ?? []),
      unlabeledScores: scoreDistribution(extras.unlabeledScores ?? []),
    };
  }

  const precision =
    support.length === 0 ? null : support.reduce((sum, score) => sum + (score.precisionAt3 ?? 0), 0) / support.length;
  const recall =
    support.length === 0 ? null : support.reduce((sum, score) => sum + (score.recallAt3 ?? 0), 0) / support.length;
  const mrr =
    support.length === 0 ? null : support.reduce((sum, score) => sum + (score.reciprocalRank ?? 0), 0) / support.length;
  const weak =
    support.length === 0 ? null : support.filter((score) => score.weakResult === true).length / support.length;
  const noSupportReturned =
    noSupport.length === 0 ? null : noSupport.filter((score) => score.irrelevantHit === true).length / noSupport.length;

  return {
    labeledCount: labeled.length,
    unlabeledCount: scores.length - labeled.length,
    supportLabeledCount: support.length,
    noSupportLabeledCount: noSupport.length,
    precisionAt3: precision,
    recallAt3: recall,
    mrr,
    weakResultRate: weak,
    noSupportReturnedRate: noSupportReturned,
    overlapRate,
    relevantScores: scoreDistribution(extras.relevantScores ?? []),
    irrelevantScores: scoreDistribution(extras.irrelevantScores ?? []),
    unlabeledScores: scoreDistribution(extras.unlabeledScores ?? []),
  };
}
