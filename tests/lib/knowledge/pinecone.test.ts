import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { IndexModel, ListOptions, ListResponse } from "@pinecone-database/pinecone";
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  KNOWLEDGE_SOURCE_ID,
  readKnowledgeConfig,
} from "@/lib/knowledge/config";
import { KnowledgeError } from "@/lib/knowledge/errors";
import {
  assertIndexCompatible,
  bindVectorIndex,
  buildVectorIndexCreateOptions,
  deleteObsoleteVectors,
  type VectorIndexClient,
} from "@/lib/knowledge/pinecone";
import { buildVectorId } from "@/lib/knowledge/vector-ids";

function config() {
  return readKnowledgeConfig({
    OPENAI_API_KEY: "openai-test",
    PINECONE_API_KEY: "pinecone-test",
  });
}

function indexModel(
  fields: Record<string, unknown>,
  deployment: IndexModel["deployment"] = {
    deploymentType: "managed",
    cloud: "aws",
    region: "us-east-1",
  },
): IndexModel {
  return {
    name: "cyl-company-knowledge-dev",
    schema: { fields },
    status: { ready: true, state: "Ready" },
    deployment,
  } as IndexModel;
}

describe("Pinecone vector index", () => {
  it("builds a Vectors API dense schema and does not request integrated embedding", () => {
    const options = buildVectorIndexCreateOptions(config());
    assert.equal("schema" in options && options.schema !== undefined, true);
    if (!("schema" in options) || options.schema === undefined) return;
    const field = options.schema.fields._values;
    assert.equal(field?.type, "dense_vector");
    if (field?.type !== "dense_vector") return;
    assert.equal(field.dimension, DEFAULT_EMBEDDING_DIMENSIONS);
    assert.equal(field.metric, "cosine");
    assert.equal(options.deployment?.deploymentType, "managed");
    if (options.deployment?.deploymentType !== "managed") return;
    assert.equal(options.deployment.cloud, "aws");
    assert.equal(options.deployment.region, "us-east-1");
    assert.equal("dimension" in options, false);
  });

  it("accepts a matching index and rejects incompatible ones without changing them", () => {
    assert.doesNotThrow(() =>
      assertIndexCompatible(
        indexModel({
          _values: { type: "dense_vector", dimension: 1536, metric: "cosine" },
        }),
        1536,
      ),
    );
    assert.throws(
      () =>
        assertIndexCompatible(
          indexModel({
            _values: { type: "dense_vector", dimension: 1024, metric: "cosine" },
          }),
          1536,
        ),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.match(error.message, /not truncated or padded/);
        assert.match(error.message, /not changed/);
        return true;
      },
    );
    assert.throws(
      () =>
        assertIndexCompatible(
          indexModel({
            chunk_text: { type: "string", embed: { model: "llama-text-embed-v2" } },
          }),
          1536,
        ),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.match(error.message, /Vectors API/);
        return true;
      },
    );
    assert.throws(
      () =>
        assertIndexCompatible(
          indexModel(
            { _values: { type: "dense_vector", dimension: 1536, metric: "cosine" } },
            { deploymentType: "managed", cloud: "aws", region: "eu-west-1" },
          ),
          1536,
        ),
      (error: unknown) => error instanceof KnowledgeError,
    );
  });

  it("deletes only this source and namespace, using a metadata filter for other hashes", async () => {
    const keepHash = "b".repeat(64);
    const keepId = buildVectorId(KNOWLEDGE_SOURCE_ID, keepHash, 0);
    const oldId = buildVectorId(KNOWLEDGE_SOURCE_ID, "a".repeat(64), 0);
    const otherId = "other-document:cccc:0";
    const calls: Array<Record<string, unknown>> = [];
    const index = {
      async listPaginated(): Promise<ListResponse> {
        return { vectors: [{ id: keepId }, { id: oldId }, { id: otherId }] };
      },
      async deleteMany(options: { ids?: string[]; filter?: object; namespace?: string }) {
        calls.push(options);
      },
      async upsert() {
        return undefined;
      },
      async query() {
        return { matches: [], namespace: "company-knowledge" };
      },
    } as VectorIndexClient;

    const removed = await deleteObsoleteVectors(index, "company-knowledge", {
      sourceId: KNOWLEDGE_SOURCE_ID,
      keepHash,
      keepCount: 1,
    });
    assert.equal(removed, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], {
      namespace: "company-knowledge",
      filter: {
        sourceId: { $eq: KNOWLEDGE_SOURCE_ID },
        sourceHash: { $ne: keepHash },
      },
    });
    const ids = calls[1]?.ids;
    assert.deepEqual(ids, [oldId]);
    assert.equal(Array.isArray(ids) && ids.includes(otherId), false);
    assert.equal(Array.isArray(ids) && ids.includes(keepId), false);
  });

  it("follows every list page and deletes obsolete ids from later pages", async () => {
    const keepHash = "b".repeat(64);
    const keepId = buildVectorId(KNOWLEDGE_SOURCE_ID, keepHash, 0);
    const obsoleteId = buildVectorId(KNOWLEDGE_SOURCE_ID, "c".repeat(64), 0);
    const otherSourceId = "other-document:dddd:0";
    const pageToken = "next-page-token";
    const listCalls: ListOptions[] = [];
    const deleteCalls: Array<{ ids?: string[]; filter?: object; namespace?: string }> = [];
    const index = {
      async listPaginated(options?: ListOptions): Promise<ListResponse> {
        listCalls.push({ ...options });
        if (listCalls.length === 1) {
          return {
            vectors: [{ id: keepId }],
            pagination: { next: pageToken },
          };
        }
        return { vectors: [{ id: obsoleteId }, { id: otherSourceId }] };
      },
      async deleteMany(options: { ids?: string[]; filter?: object; namespace?: string }) {
        deleteCalls.push(options);
      },
      async upsert() {
        return undefined;
      },
      async query() {
        return { matches: [], namespace: "company-knowledge" };
      },
    } as VectorIndexClient;

    const removed = await deleteObsoleteVectors(index, "company-knowledge", {
      sourceId: KNOWLEDGE_SOURCE_ID,
      keepHash,
      keepCount: 1,
    });

    assert.equal(listCalls.length, 2);
    assert.equal(listCalls[0]?.namespace, "company-knowledge");
    assert.equal(listCalls[0]?.paginationToken, undefined);
    assert.equal(listCalls[1]?.namespace, "company-knowledge");
    assert.equal(listCalls[1]?.paginationToken, pageToken);
    assert.equal(listCalls[1]?.prefix, `${KNOWLEDGE_SOURCE_ID}:`);
    assert.equal(removed, 1);
    assert.equal(deleteCalls.every((call) => call.namespace === "company-knowledge"), true);
    const deletedIds = deleteCalls.flatMap((call) => call.ids ?? []);
    assert.deepEqual(deletedIds, [obsoleteId]);
    assert.equal(deletedIds.includes(otherSourceId), false);
    assert.equal(deletedIds.includes(keepId), false);
  });

  it("rejects an existing dotproduct index without creating or replacing it", () => {
    assert.throws(
      () =>
        assertIndexCompatible(
          indexModel({
            _values: { type: "dense_vector", dimension: 1536, metric: "dotproduct" },
          }),
          1536,
        ),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "CONFIGURATION");
        assert.match(error.message, /dotproduct/);
        assert.match(error.message, /requires cosine/);
        assert.match(error.message, /was not changed/);
        return true;
      },
    );
    const checker = readFileSync("src/lib/knowledge/pinecone.ts", "utf8")
      .split("export function assertIndexCompatible")[1]
      ?.split("async function listVectorIds")[0];
    assert.equal(checker?.includes("createIndex"), false);
    assert.equal(checker?.includes("deleteIndex"), false);
    assert.equal(checker?.includes("configureIndex"), false);
  });

  it("queries only the configured namespace", async () => {
    const queries: Array<{ namespace?: string; topK: number }> = [];
    const index = {
      async listPaginated() {
        return { vectors: [] };
      },
      async deleteMany() {
        return undefined;
      },
      async upsert() {
        return undefined;
      },
      async query(options: { namespace?: string; topK: number; vector: number[] }) {
        queries.push({ namespace: options.namespace, topK: options.topK });
        return {
          matches: [],
          namespace: options.namespace ?? "",
        };
      },
    } as VectorIndexClient;
    const client = bindVectorIndex(index, config());
    await client.search({
      vector: Array.from({ length: 1536 }, () => 0.1),
      topK: 3,
      namespace: "company-knowledge",
    });
    assert.deepEqual(queries, [{ namespace: "company-knowledge", topK: 3 }]);
    await assert.rejects(
      () =>
        client.search({
          vector: Array.from({ length: 1536 }, () => 0.1),
          topK: 3,
          namespace: "other-namespace",
        }),
      (error: unknown) => error instanceof KnowledgeError,
    );
    assert.equal(queries.length, 1);
  });

  it("does not call the Documents API or legacy record upserts", () => {
    const files = [
      "src/lib/knowledge/pinecone.ts",
      "scripts/create-pinecone-index.ts",
      "scripts/ingest-knowledge.ts",
    ];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      assert.equal(source.includes("upsertRecords"), false, file);
      assert.equal(source.includes("deleteAll"), false, file);
      assert.equal(source.includes(".documents"), false, file);
      assert.equal(source.includes("createIndexForModel"), false, file);
    }
  });
});
