import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  excerptsSupportQuestion,
  mergeRetrievedById,
  multiPartQueries,
  primaryRetrievalQuery,
  partCovered,
  selectExcerpts,
  selectiveQuery,
} from "@/lib/knowledge/chat-retrieval";
import type { RetrievedChunk } from "@/lib/knowledge/types";

function chunk(id: string, chunkIndex: number, text: string, score = 0.5): RetrievedChunk {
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

describe("chat retrieval selection", () => {
  it("keeps the original question unless a measured rewrite applies", () => {
    assert.equal(selectiveQuery("What services do you provide?"), null);
    assert.equal(selectiveQuery("Do you build websites?"), null);
    assert.equal(selectiveQuery("What kind of work does your team take on?"), "What services does CodeYourLogic provide?");
    assert.equal(selectiveQuery("How many engineers work at CodeYourLogic?"), "published figures team size engineers");
    assert.equal(selectiveQuery("What projects have you worked on?"), "Portfolio and published work");
  });

  it("uses the visitor question on a standalone turn and the planner query on a follow-up", () => {
    assert.equal(
      primaryRetrievalQuery({
        message: "What services do you provide?",
        historyLength: 0,
        topicRelation: "new",
        searchQuery: "services offered by CodeYourLogic",
      }),
      "What services do you provide?",
    );
    assert.equal(
      primaryRetrievalQuery({
        message: "Can your team build this?",
        historyLength: 2,
        topicRelation: "continue",
        searchQuery: "Does CodeYourLogic build payment gateway integration?",
      }),
      "Does CodeYourLogic build payment gateway integration?",
    );
  });

  it("keeps adjacent relevant continuation and drops a neighbor with no question overlap", () => {
    const selected = selectExcerpts(
      [
        chunk("c159", 159, "Portfolio and published work. Featured work is on the homepage.", 0.6),
        chunk("c160", 160, "Panthor Sports featured work overview.", 0.5),
        chunk("n1", 12, "Web development service page.", 0.4),
        chunk("n2", 3, "Company overview.", 0.3),
        chunk("n3", 164, "Frequently asked questions.", 0.2),
      ],
      "Portfolio and published work",
    );
    assert.equal(selected.some((item) => item.id === "c159"), true);
    assert.equal(selected.some((item) => item.id === "c160"), true);
    assert.equal(selected.length <= 3, true);
  });

  it("keeps named portfolio continuation even when other excerpts share query words", () => {
    const selected = selectExcerpts(
      [
        chunk("c159", 159, "Portfolio and published work. Featured work is on the homepage.", 0.6),
        chunk("n177", 177, "Published terms about intellectual property.", 0.5),
        chunk("n163", 163, "Published testimonials that are not the featured work list.", 0.4),
        chunk("n154", 154, "Published communication during a product build.", 0.3),
        chunk("c160", 160, "Panthor Sports featured work overview.", 0),
      ],
      "Portfolio and published work",
    );
    assert.equal(selected.some((item) => item.id === "c159"), true);
    assert.equal(selected.some((item) => item.id === "c160"), true);
    assert.equal(selected.length <= 3, true);
  });

  it("drops a redundant overlapping neighbor that adds no question overlap", () => {
    const selected = selectExcerpts(
      [
        chunk("a", 8, "What services do you provide? Web Development and Mobile Development.", 0.6),
        chunk("b", 9, "Web Development and Mobile Development. Custom CRM and ERP.", 0.55),
        chunk("c", 40, "Unrelated office hours note.", 0.4),
        chunk("d", 41, "Unrelated office hours note. Parking is nearby.", 0.3),
        chunk("e", 90, "Another unrelated paragraph.", 0.2),
      ],
      "What services do you provide?",
    );
    assert.equal(selected.some((item) => item.id === "a"), true);
    assert.equal(selected.some((item) => item.id === "d"), false);
    assert.equal(selected.length <= 3, true);
  });

  it("merges multi-query results by unique chunk id", () => {
    const merged = mergeRetrievedById([
      [chunk("web", 12, "Web development"), chunk("tech", 168, "Technologies")],
      [chunk("tech", 168, "Technologies"), chunk("faq", 165, "Services FAQ")],
    ]);
    assert.deepEqual(
      merged.map((item) => item.id),
      ["web", "tech", "faq"],
    );
  });

  it("splits a genuine multi-part company question", () => {
    assert.deepEqual(multiPartQueries("Do you build websites, and which technologies do you use?"), [
      "Do you build websites?",
      "which technologies do you use?",
    ]);
    assert.equal(multiPartQueries("What services do you provide?"), null);
    assert.equal(multiPartQueries("What services do you offer, and can we meet tomorrow at 3 pm?"), null);
  });

  it("does not treat a technology excerpt as covering the website part of a mixed question", () => {
    assert.equal(
      partCovered("Do you build websites?", [
        chunk("tech", 168, "What technologies do you use? Representative tools include React and Next.js."),
      ]),
      false,
    );
    assert.equal(
      partCovered("Do you build websites?", [
        chunk("web", 12, "Web development at CodeYourLogic is the service for software used in a browser."),
      ]),
      true,
    );
  });

  it("requires published engineer and portfolio evidence before answering those questions", () => {
    assert.equal(
      excerptsSupportQuestion("How many engineers work at CodeYourLogic?", [
        chunk("faq", 164, "What does CodeYourLogic do?"),
      ]),
      false,
    );
    assert.equal(
      excerptsSupportQuestion("How many engineers work at CodeYourLogic?", [
        chunk("fig", 5, "The website publishes 50+ engineers, and they are not audited service levels."),
      ]),
      true,
    );
    assert.equal(
      excerptsSupportQuestion("What projects have you worked on?", [chunk("faq", 164, "What does CodeYourLogic do?")]),
      false,
    );
    assert.equal(
      excerptsSupportQuestion("What projects have you worked on?", [
        chunk("port", 159, "Portfolio and published work. Featured work is on the homepage."),
      ]),
      true,
    );
  });
});
