import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  scoreDistribution,
  scoreRetrieval,
  summarizeRetrieval,
} from "@/lib/knowledge/retrieval-metrics";

describe("retrieval metrics", () => {
  it("calculates precision at 3, recall at 3, and reciprocal rank for several relevant ids", () => {
    const score = scoreRetrieval({
      relevantChunkIds: ["a", "b", "c"],
      retrievedChunkIds: ["z", "a", "b"],
    });
    assert.equal(score.labeled, true);
    assert.equal(score.precisionAt3, 2 / 3);
    assert.equal(score.recallAt3, 2 / 3);
    assert.equal(score.reciprocalRank, 1 / 2);
    assert.equal(score.weakResult, false);
    assert.equal(score.irrelevantHit, true);
  });

  it("leaves unlabeled questions out of the average", () => {
    const unlabeled = scoreRetrieval({ relevantChunkIds: [], retrievedChunkIds: ["a"] });
    const missing = scoreRetrieval({ relevantChunkIds: null, retrievedChunkIds: ["a"] });
    const labeled = scoreRetrieval({ relevantChunkIds: ["a"], retrievedChunkIds: ["a"] });
    assert.equal(unlabeled.labeled, false);
    assert.equal(unlabeled.recallAt3, null);
    assert.equal(unlabeled.precisionAt3, null);
    assert.equal(missing.reciprocalRank, null);
    const summary = summarizeRetrieval([unlabeled, missing, labeled]);
    assert.equal(summary.labeledCount, 1);
    assert.equal(summary.unlabeledCount, 2);
    assert.equal(summary.precisionAt3, 1 / 3);
    assert.equal(summary.recallAt3, 1);
    assert.equal(summary.mrr, 1);
  });

  it("scores an empty result as a miss and ignores duplicate or blank ids", () => {
    const empty = scoreRetrieval({ relevantChunkIds: ["a"], retrievedChunkIds: [] });
    assert.equal(empty.precisionAt3, 0);
    assert.equal(empty.recallAt3, 0);
    assert.equal(empty.reciprocalRank, 0);
    assert.equal(empty.weakResult, true);
    const duplicates = scoreRetrieval({
      relevantChunkIds: ["a"],
      retrievedChunkIds: [" ", "a", "a", "b"],
    });
    assert.equal(duplicates.precisionAt3, 1 / 3);
    assert.equal(duplicates.recallAt3, 1);
    assert.equal(duplicates.reciprocalRank, 1);
  });

  it("does not average an empty label set as zero", () => {
    const summary = summarizeRetrieval([scoreRetrieval({ relevantChunkIds: [" "], retrievedChunkIds: [] })]);
    assert.equal(summary.labeledCount, 0);
    assert.equal(summary.recallAt3, null);
    assert.equal(summary.mrr, null);
    assert.equal(summary.precisionAt3, null);
    assert.equal(summary.weakResultRate, null);
  });

  it("does not treat a labeled no-support question as a successful retrieval", () => {
    const empty = scoreRetrieval({
      relevantChunkIds: [],
      retrievedChunkIds: [],
      expectsSupport: false,
      labelStatus: "labeled",
    });
    const returned = scoreRetrieval({
      relevantChunkIds: [],
      retrievedChunkIds: ["noise"],
      expectsSupport: false,
      labelStatus: "labeled",
    });
    assert.equal(empty.labeled, true);
    assert.equal(empty.expectsSupport, false);
    assert.equal(empty.precisionAt3, 1);
    assert.equal(empty.recallAt3, null);
    assert.equal(empty.reciprocalRank, null);
    assert.equal(empty.irrelevantHit, false);
    assert.equal(returned.precisionAt3, 0);
    assert.equal(returned.irrelevantHit, true);
    assert.equal(returned.weakResult, null);

    const support = scoreRetrieval({
      relevantChunkIds: ["a"],
      retrievedChunkIds: ["z", "y", "x"],
      expectsSupport: true,
      labelStatus: "labeled",
    });
    const summary = summarizeRetrieval([empty, returned, support], { overlapFlags: [false, true, true] });
    assert.equal(summary.supportLabeledCount, 1);
    assert.equal(summary.noSupportLabeledCount, 2);
    assert.equal(summary.precisionAt3, 0);
    assert.equal(summary.recallAt3, 0);
    assert.equal(summary.mrr, 0);
    assert.equal(summary.weakResultRate, 1);
    assert.equal(summary.noSupportReturnedRate, 1 / 2);
    assert.equal(summary.overlapRate, 2 / 3);
  });

  it("keeps labeled questions with labelStatus unlabeled out of quality averages", () => {
    const score = scoreRetrieval({
      relevantChunkIds: ["a"],
      retrievedChunkIds: ["a"],
      labelStatus: "unlabeled",
    });
    assert.equal(score.labeled, false);
    assert.equal(score.precisionAt3, null);
  });

  it("summarizes relevant and irrelevant score distributions separately", () => {
    const relevant = scoreDistribution([0.82, 0.74, 0.91]);
    const irrelevant = scoreDistribution([0.41, 0.55]);
    assert.equal(relevant.count, 3);
    assert.equal(relevant.min, 0.74);
    assert.equal(relevant.max, 0.91);
    assert.equal(relevant.median, 0.82);
    assert.equal(irrelevant.mean, 0.48);
    assert.deepEqual(scoreDistribution([]), {
      count: 0,
      min: null,
      max: null,
      mean: null,
      median: null,
    });

    const summary = summarizeRetrieval(
      [scoreRetrieval({ relevantChunkIds: ["a"], retrievedChunkIds: ["a", "b"] })],
      {
        relevantScores: [0.82, 0.74, 0.91],
        irrelevantScores: [0.41, 0.55],
        unlabeledScores: [0.33],
      },
    );
    assert.equal(summary.relevantScores.mean, (0.82 + 0.74 + 0.91) / 3);
    assert.equal(summary.irrelevantScores.max, 0.55);
    assert.equal(summary.unlabeledScores.count, 1);
  });
});
