import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { chunkDocumentText } from "@/lib/knowledge/chunker";
import { KNOWLEDGE_DOCUMENT_LABEL, KNOWLEDGE_SOURCE_ID } from "@/lib/knowledge/config";
import { extractDocxText, hashDocumentBytes, readDocxFile } from "@/lib/knowledge/document-extractor";
import { parseRetrievalLabels } from "@/lib/knowledge/retrieval-eval";
import { buildVectorId } from "@/lib/knowledge/vector-ids";

const REQUIRED_CATEGORIES = [
  "services",
  "web",
  "mobile",
  "crm-erp",
  "woocommerce",
  "ai-blockchain",
  "pricing",
  "certifications",
  "guarantees",
  "location-contact",
  "general-technical",
  "mixed",
  "similar-terminology",
  "no-support",
];

describe("retrieval labels", () => {
  it("keeps a human-reviewed dataset whose chunk ids exist in the current document", async () => {
    const root = resolve(__dirname, "../../..");
    const labels = parseRetrievalLabels(
      JSON.parse(readFileSync(resolve(root, "src/lib/knowledge/retrieval-labels.json"), "utf8")),
    );
    const bytes = await readDocxFile(resolve(root, KNOWLEDGE_DOCUMENT_LABEL), KNOWLEDGE_DOCUMENT_LABEL);
    const hash = hashDocumentBytes(bytes);
    const text = await extractDocxText(bytes, KNOWLEDGE_DOCUMENT_LABEL);
    const chunks = await chunkDocumentText(text);
    const validIds = new Set(chunks.map((_, index) => buildVectorId(KNOWLEDGE_SOURCE_ID, hash, index)));

    assert.equal(labels.sourceHash, hash);
    assert.equal(labels.cases.length >= 40 && labels.cases.length <= 60, true);
    assert.equal(new Set(labels.cases.map((item) => item.id)).size, labels.cases.length);

    const categories = new Set(labels.cases.map((item) => item.category));
    for (const category of REQUIRED_CATEGORIES) {
      assert.equal(categories.has(category), true, category);
    }

    for (const item of labels.cases) {
      assert.equal(item.labelStatus, "labeled", item.id);
      assert.equal(typeof item.expectsSupport, "boolean", item.id);
      if (item.expectsSupport) {
        assert.equal(item.relevantChunkIds.length > 0, true, item.id);
      } else {
        assert.deepEqual(item.relevantChunkIds, []);
      }
      for (const id of item.relevantChunkIds) {
        assert.equal(validIds.has(id), true, `${item.id} ${id}`);
      }
    }
  });
});
