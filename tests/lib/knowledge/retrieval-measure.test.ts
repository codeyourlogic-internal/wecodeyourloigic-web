import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compareQueryScores,
  coverageCount,
  estimateDistinctSelection,
  mergeRetrievedById,
  partCoverage,
  plannerQueryUnavailable,
  rankHits,
  scoreLabel,
  summarizeComparison,
  supportingRankReport,
} from "@/lib/knowledge/retrieval-measure";
import type { RetrievalLabel } from "@/lib/knowledge/retrieval-metrics";
import type { RetrievedChunk } from "@/lib/knowledge/types";

function chunk(id: string, chunkIndex: number, text: string, score = 0.8): RetrievedChunk {
  return {
    id,
    text,
    score,
    sourceId: "company-knowledge",
    sourceDocument: "knowledge/company-knowledge.docx",
    sourceHash: "abc",
    chunkIndex,
    title: "company-knowledge",
  };
}

function label(overrides: Partial<RetrievalLabel> = {}): RetrievalLabel {
  return {
    id: "q",
    question: "What services do you provide?",
    expectsSupport: true,
    labelStatus: "labeled",
    relevantChunkIds: ["a", "b"],
    ...overrides,
  };
}

describe("retrieval measurement", () => {
  it("compares raw and rewritten query metrics as improved, worsened, or unchanged", () => {
    const baseline = scoreLabel(label(), ["z", "a", "y"]);
    const better = scoreLabel(label(), ["a", "b", "z"]);
    const worse = scoreLabel(label(), ["z", "y", "x"]);
    const same = scoreLabel(label(), ["z", "a", "y"]);
    assert.equal(compareQueryScores(baseline, better), "improved");
    assert.equal(compareQueryScores(baseline, worse), "worsened");
    assert.equal(compareQueryScores(baseline, same), "unchanged");
    assert.equal(compareQueryScores(baseline, null), "unavailable");

    const summary = summarizeComparison([baseline, worse], [better, null]);
    assert.equal(summary.improved, 1);
    assert.equal(summary.unavailable, 1);
    assert.equal(summary.baseline.recallAt3, 0.25);
    assert.equal(summary.pairedBaseline?.recallAt3, 0.5);
    assert.equal(summary.candidate?.recallAt3, 1);
  });

  it("reports whether supporting chunks appear in ranks 1-3 or only 4-5", () => {
    const chunks = [
      chunk("n1", 1, "noise one", 0.7),
      chunk("n2", 2, "noise two", 0.6),
      chunk("n3", 3, "noise three", 0.5),
      chunk("hit", 5, "50+ engineers", 0.4),
      chunk("n5", 8, "noise five", 0.3),
    ];
    const report = supportingRankReport(chunks, ["hit"]);
    assert.equal(report.appearsInTop3, false);
    assert.equal(report.appearsOnlyAtRanks4To5, true);
    assert.equal(report.found[0]?.rank, 4);
    assert.deepEqual(
      rankHits(chunks, ["hit"]).map((item) => item.rank),
      [1, 2, 3, 4, 5],
    );
    const top3 = supportingRankReport(chunks.slice(0, 3), ["hit"]);
    assert.equal(top3.appearsInTop3, false);
    assert.deepEqual(top3.missing, ["hit"]);
  });

  it("merges multi-query results by unique chunk id and keeps the first rank", () => {
    const merged = mergeRetrievedById([
      [chunk("a", 12, "websites", 0.7), chunk("b", 11, "stack", 0.6)],
      [chunk("b", 11, "stack", 0.9), chunk("c", 168, "faq", 0.5)],
    ]);
    assert.deepEqual(
      merged.map((item) => item.id),
      ["a", "b", "c"],
    );
    assert.equal(merged[1]?.score, 0.6);
  });

  it("reports multi-part coverage for single and merged retrieval", () => {
    const parts = [
      { id: "websites", label: "website development", relevantChunkIds: ["web"] },
      { id: "technologies", label: "technologies used", relevantChunkIds: ["tech"] },
    ];
    const single = partCoverage(parts, ["tech", "other"]);
    const merged = partCoverage(parts, ["tech", "web"]);
    assert.equal(coverageCount(single), 1);
    assert.equal(coverageCount(merged), 2);
    assert.equal(single[0]?.covered, false);
    assert.equal(merged[0]?.covered, true);
  });

  it("keeps adjacent chunks when both are relevant and skips a neighbor that adds no relevant information", () => {
    const bothRelevant = estimateDistinctSelection(
      [
        chunk("c42", 42, "What Flutter is. Flutter is a UI toolkit.", 0.7),
        chunk("c43", 43, "Flutter is a UI toolkit. Flutter suits teams that want one codebase.", 0.6),
        chunk("n1", 10, "unrelated", 0.5),
        chunk("n2", 11, "more unrelated", 0.4),
        chunk("n3", 20, "still unrelated", 0.3),
      ],
      ["c42", "c43"],
    );
    assert.equal(bothRelevant.notes.bothRelevantAdjacent, true);
    assert.equal(bothRelevant.notes.estimatedLostContinuation, false);
    assert.deepEqual(
      bothRelevant.selected.map((item) => item.id),
      ["c42", "c43", "n1"],
    );

    const wasted = estimateDistinctSelection(
      [
        chunk("hit", 34, "Mobile development at CodeYourLogic", 0.7),
        chunk("near", 35, "adjacent leftover", 0.6),
        chunk("near2", 36, "more leftover", 0.5),
        chunk("other", 80, "another topic", 0.4),
        chunk("need", 90, "needed fact", 0.3),
      ],
      ["hit", "need"],
    );
    assert.equal(wasted.notes.wastedNeighbor, true);
    assert.equal(wasted.notes.estimatedCoverageGain, true);
    assert.equal(wasted.selected.some((item) => item.id === "need"), true);

    const laterRelevant = estimateDistinctSelection(
      [
        chunk("keep", 34, "needed first fact", 0.7),
        chunk("near", 80, "unrelated topic", 0.6),
        chunk("other", 90, "more unrelated", 0.5),
        chunk("fill", 100, "still unrelated", 0.4),
        chunk("need", 12, "needed later fact", 0.3),
      ],
      ["keep", "need"],
    );
    assert.equal(laterRelevant.notes.estimatedCoverageGain, true);
    assert.equal(laterRelevant.selected.some((item) => item.id === "need"), true);
  });

  it("treats candidate query failures and unavailable planner results as unavailable", () => {
    assert.equal(plannerQueryUnavailable({ needsKnowledge: true, searchQuery: "services", plannerAvailable: false }), true);
    assert.equal(plannerQueryUnavailable({ needsKnowledge: false, searchQuery: null, plannerAvailable: true }), true);
    assert.equal(plannerQueryUnavailable({ needsKnowledge: true, searchQuery: null, plannerAvailable: true }), true);
    assert.equal(plannerQueryUnavailable({ needsKnowledge: true, searchQuery: "services", plannerAvailable: true }), false);
    const baseline = scoreLabel(label(), ["a"]);
    assert.equal(compareQueryScores(baseline, null), "unavailable");
  });
});
