import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_CHUNK_OVERLAP,
  MAX_CHUNK_SIZE,
} from "@/lib/knowledge/config";
import { chunkDocumentText } from "@/lib/knowledge/chunker";
import { KnowledgeError } from "@/lib/knowledge/errors";

describe("knowledge chunking", () => {
  it("splits normal text on paragraph boundaries", async () => {
    const first = "A".repeat(500);
    const second = "B".repeat(500);
    const chunks = await chunkDocumentText(`${first}\n\n${second}`, {
      chunkSize: 800,
      chunkOverlap: 100,
    });
    assert.deepEqual(chunks, [first, second]);
  });

  it("rejects empty text", async () => {
    await assert.rejects(
      () => chunkDocumentText("  \n\t "),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "DOCUMENT_EMPTY");
        return true;
      },
    );
  });

  it("overlaps consecutive character chunks", async () => {
    const text = Array.from({ length: 250 }, (_, index) =>
      String.fromCharCode(33 + (index % 90)),
    ).join("");
    const chunks = await chunkDocumentText(text, {
      chunkSize: 100,
      chunkOverlap: 20,
    });
    assert.ok(chunks.length >= 3);
    assert.ok(chunks.every((chunk) => chunk.length <= 100));
    assert.equal(chunks[1]?.slice(0, 20), chunks[0]?.slice(-20));
  });

  it("accepts the maximum character size and rejects a larger setting", async () => {
    const accepted = await chunkDocumentText("Short sentence.", {
      chunkSize: MAX_CHUNK_SIZE,
      chunkOverlap: MAX_CHUNK_OVERLAP,
    });
    assert.deepEqual(accepted, ["Short sentence."]);
    await assert.rejects(
      () => chunkDocumentText("Short sentence.", { chunkSize: 1201, chunkOverlap: 100 }),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "CHUNK_CONFIG");
        assert.match(error.message, /character-based/);
        return true;
      },
    );
  });

  it("rejects overlap that is not smaller than the chunk size", async () => {
    await assert.rejects(
      () => chunkDocumentText("Short sentence.", { chunkSize: 100, chunkOverlap: 100 }),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "CHUNK_CONFIG");
        return true;
      },
    );
    await assert.rejects(
      () => chunkDocumentText("Short sentence.", { chunkSize: 800, chunkOverlap: 201 }),
      (error: unknown) => error instanceof KnowledgeError,
    );
  });

  it("rejects a produced chunk that exceeds the configured character limit", async () => {
    await assert.rejects(
      () =>
        chunkDocumentText("ignored", { chunkSize: 800, chunkOverlap: 100 }, async () => [
          "x".repeat(801),
        ]),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "CHUNK_CONFIG");
        assert.match(error.message, /801/);
        return true;
      },
    );
  });
});
