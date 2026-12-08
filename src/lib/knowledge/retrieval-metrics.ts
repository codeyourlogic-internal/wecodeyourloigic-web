export type RetrievalLabel = {
  id: string;
  question: string;
  /** Empty means the question is not labeled yet and must not count as a miss. */
  relevantChunkIds: readonly string[];
};

export type RetrievalScore = {
  labeled: boolean;
  recallAt3: number | null;
  reciprocalRank: number | null;
};

export type RetrievalSummary = {
  labeledCount: number;
  unlabeledCount: number;
  recallAt3: number | null;
  mrr: number | null;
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

/** Recall@3 and reciprocal rank. Unlabeled input returns null scores, not zero. */
export function scoreRetrieval(input: {
  relevantChunkIds?: readonly string[] | null;
  retrievedChunkIds: readonly string[];
  k?: number;
}): RetrievalScore {
  const relevant = cleanIds(input.relevantChunkIds);
  if (!relevant) return { labeled: false, recallAt3: null, reciprocalRank: null };
  const k = input.k ?? 3;
  const retrieved = uniqueInOrder(input.retrievedChunkIds).slice(0, k);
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
    recallAt3: hits / relevant.length,
    reciprocalRank,
  };
}

export function summarizeRetrieval(scores: readonly RetrievalScore[]): RetrievalSummary {
  const labeled = scores.filter((score) => score.labeled && score.recallAt3 !== null && score.reciprocalRank !== null);
  if (labeled.length === 0) {
    return { labeledCount: 0, unlabeledCount: scores.length, recallAt3: null, mrr: null };
  }
  const recall = labeled.reduce((sum, score) => sum + (score.recallAt3 ?? 0), 0) / labeled.length;
  const mrr = labeled.reduce((sum, score) => sum + (score.reciprocalRank ?? 0), 0) / labeled.length;
  return {
    labeledCount: labeled.length,
    unlabeledCount: scores.length - labeled.length,
    recallAt3: recall,
    mrr,
  };
}
