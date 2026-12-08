import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scoreRetrieval, summarizeRetrieval } from "@/lib/knowledge/retrieval-metrics";

describe("retrieval metrics", () => {
  it("calculates recall at 3 and reciprocal rank for several relevant ids", () => {
    const score = scoreRetrieval({
      relevantChunkIds: ["a", "b", "c"],
      retrievedChunkIds: ["z", "a", "b"],
    });
    assert.equal(score.labeled, true);
    assert.equal(score.recallAt3, 2 / 3);
    assert.equal(score.reciprocalRank, 1 / 2);
  });

  it("leaves unlabeled questions out of the average", () => {
    const unlabeled = scoreRetrieval({ relevantChunkIds: [], retrievedChunkIds: ["a"] });
    const missing = scoreRetrieval({ relevantChunkIds: null, retrievedChunkIds: ["a"] });
    const labeled = scoreRetrieval({ relevantChunkIds: ["a"], retrievedChunkIds: ["a"] });
    assert.equal(unlabeled.labeled, false);
    assert.equal(unlabeled.recallAt3, null);
    assert.equal(missing.reciprocalRank, null);
    const summary = summarizeRetrieval([unlabeled, missing, labeled]);
    assert.equal(summary.labeledCount, 1);
    assert.equal(summary.unlabeledCount, 2);
    assert.equal(summary.recallAt3, 1);
    assert.equal(summary.mrr, 1);
  });

  it("scores an empty result as a miss and ignores duplicate or blank ids", () => {
    const empty = scoreRetrieval({ relevantChunkIds: ["a"], retrievedChunkIds: [] });
    assert.equal(empty.recallAt3, 0);
    assert.equal(empty.reciprocalRank, 0);
    const duplicates = scoreRetrieval({
      relevantChunkIds: ["a"],
      retrievedChunkIds: [" ", "a", "a", "b"],
    });
    assert.equal(duplicates.recallAt3, 1);
    assert.equal(duplicates.reciprocalRank, 1);
  });

  it("does not average an empty label set as zero", () => {
    const summary = summarizeRetrieval([scoreRetrieval({ relevantChunkIds: [" "], retrievedChunkIds: [] })]);
    assert.equal(summary.labeledCount, 0);
    assert.equal(summary.recallAt3, null);
    assert.equal(summary.mrr, null);
  });
});
