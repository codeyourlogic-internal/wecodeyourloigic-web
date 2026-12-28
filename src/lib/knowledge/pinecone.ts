import {
  Errors,
  Pinecone,
  classifyIndexShape,
  deriveDimension,
  deriveMetric,
  type CreateIndexOptions,
  type Index,
  type IndexModel,
  type ListOptions,
} from "@pinecone-database/pinecone";
import {
  KNOWLEDGE_SOURCE_ID,
  PINECONE_CLOUD,
  PINECONE_METRIC,
  PINECONE_REGION,
  type KnowledgeConfig,
} from "@/lib/knowledge/config";
import { KnowledgeError, wrapExternalError } from "@/lib/knowledge/errors";
import type {
  KnowledgeMetadata,
  KnowledgeSearcher,
  KnowledgeVector,
  KnowledgeWriter,
  SearchMatch,
} from "@/lib/knowledge/types";
import {
  buildVectorId,
  selectObsoleteVectorIds,
} from "@/lib/knowledge/vector-ids";

const UPSERT_BATCH_SIZE = 100;
const DELETE_BATCH_SIZE = 100;
const MAX_LIST_PAGES = 1000;

export type VectorIndexClient = Pick<
  Index<KnowledgeMetadata>,
  "upsert" | "query" | "deleteMany" | "listPaginated"
> & {
  fetch?: Index<KnowledgeMetadata>["fetch"];
};

export type KnowledgeFetcher = {
  fetchByIds(ids: readonly string[]): Promise<SearchMatch[]>;
};

export type KnowledgeVectorClient = KnowledgeWriter & KnowledgeSearcher & KnowledgeFetcher;

/**
 * Traditional dense index. The reserved `_values` field selects the Vectors API.
 * Integrated embedding and the Documents API are not used.
 */
export function buildVectorIndexCreateOptions(
  config: KnowledgeConfig,
): CreateIndexOptions {
  return {
    name: config.pineconeIndex,
    schema: {
      fields: {
        _values: {
          type: "dense_vector",
          dimension: config.embeddingDimensions,
          metric: PINECONE_METRIC,
        },
      },
    },
    deployment: {
      deploymentType: "managed",
      cloud: PINECONE_CLOUD,
      region: PINECONE_REGION,
    },
    waitUntilReady: true,
  };
}

export function assertIndexCompatible(
  model: IndexModel,
  dimensions: number,
): void {
  const shape = classifyIndexShape(model);
  if (shape !== "vectors-api") {
    throw new KnowledgeError(
      "CONFIGURATION",
      `Pinecone index "${model.name}" does not use the Vectors API (reported shape: ${shape}). The index was not changed.`,
    );
  }

  const dimension = deriveDimension(model);
  const metric = deriveMetric(model);
  const actualDimension = dimension.outcome === "value" ? dimension.value : "unavailable";
  const actualMetric = metric.outcome === "value" ? metric.value : "unavailable";

  if (dimension.outcome !== "value" || dimension.value !== dimensions) {
    throw new KnowledgeError(
      "CONFIGURATION",
      `Pinecone index "${model.name}" has dimension ${actualDimension}, but OPENAI_EMBEDDING_DIMENSIONS is ${dimensions}. Vectors were not truncated or padded. The index was not changed.`,
    );
  }
  if (metric.outcome !== "value" || metric.value !== PINECONE_METRIC) {
    throw new KnowledgeError(
      "CONFIGURATION",
      `Pinecone index "${model.name}" uses metric ${actualMetric}. This project requires cosine. The index was not changed.`,
    );
  }

  const deployment = model.deployment;
  if (
    deployment?.deploymentType !== "managed" ||
    deployment.cloud !== PINECONE_CLOUD ||
    deployment.region !== PINECONE_REGION
  ) {
    throw new KnowledgeError(
      "CONFIGURATION",
      `Pinecone index "${model.name}" is not a managed AWS us-east-1 index. The index was not changed.`,
    );
  }
}

async function listVectorIds(
  index: VectorIndexClient,
  namespace: string,
  prefix: string,
): Promise<string[]> {
  const ids: string[] = [];
  let paginationToken: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const options: ListOptions = { prefix, namespace, paginationToken };
    const response = await index.listPaginated(options);
    for (const item of response.vectors ?? []) {
      if (item.id) ids.push(item.id);
    }
    const next = response.pagination?.next;
    if (!next || next === paginationToken) return ids;
    paginationToken = next;
  }
  throw new KnowledgeError(
    "VECTOR_STORE",
    "Pinecone returned too many id pages for this source.",
  );
}

export async function deleteObsoleteVectors(
  index: VectorIndexClient,
  namespace: string,
  input: { sourceId: string; keepHash: string; keepCount: number },
): Promise<number> {
  const ids = await listVectorIds(index, namespace, `${input.sourceId}:`);
  const obsolete = selectObsoleteVectorIds(
    ids,
    input.sourceId,
    input.keepHash,
    input.keepCount,
  );
  if (obsolete.length === 0) return 0;

  const hasOtherHash = obsolete.some((id) => !id.startsWith(`${input.sourceId}:${input.keepHash}:`));
  if (hasOtherHash) {
    await index.deleteMany({
      namespace,
      filter: {
        sourceId: { $eq: input.sourceId },
        sourceHash: { $ne: input.keepHash },
      },
    });
  }

  for (let start = 0; start < obsolete.length; start += DELETE_BATCH_SIZE) {
    await index.deleteMany({
      namespace,
      ids: obsolete.slice(start, start + DELETE_BATCH_SIZE),
    });
  }
  return obsolete.length;
}

export function bindVectorIndex(
  index: VectorIndexClient,
  config: KnowledgeConfig,
): KnowledgeVectorClient {
  const namespace = config.pineconeNamespace;
  return {
    async listIds(prefix: string) {
      try {
        return await listVectorIds(index, namespace, prefix);
      } catch (error) {
        throw wrapExternalError(error, "VECTOR_STORE", "Pinecone list failed");
      }
    },
    async upsert(records: KnowledgeVector[]) {
      try {
        for (let start = 0; start < records.length; start += UPSERT_BATCH_SIZE) {
          const batch = records.slice(start, start + UPSERT_BATCH_SIZE);
          if (batch.length === 0) continue;
          await index.upsert({
            namespace,
            records: batch.map((record) => ({
              id: record.id,
              values: record.values,
              metadata: record.metadata,
            })),
          });
        }
      } catch (error) {
        throw wrapExternalError(error, "VECTOR_STORE", "Vector upsert failed");
      }
    },
    async deleteObsolete(input) {
      try {
        return await deleteObsoleteVectors(index, namespace, input);
      } catch (error) {
        throw wrapExternalError(error, "VECTOR_STORE", "Obsolete vector cleanup failed");
      }
    },
    async search(input) {
      if (input.namespace !== namespace) {
        throw new KnowledgeError(
          "CONFIGURATION",
          "Refusing to search a namespace other than the configured Pinecone namespace.",
        );
      }
      if (input.vector.length !== config.embeddingDimensions) {
        throw new KnowledgeError(
          "CONFIGURATION",
          `Query vector dimension ${input.vector.length} does not match OPENAI_EMBEDDING_DIMENSIONS=${config.embeddingDimensions}. Vectors were not truncated or padded.`,
        );
      }
      try {
        const response = await index.query({
          namespace,
          vector: input.vector,
          topK: input.topK,
          includeMetadata: true,
          includeValues: false,
        });
        return response.matches.flatMap((match): SearchMatch[] => {
          if (!match.id || typeof match.score !== "number") return [];
          return [{ id: match.id, score: match.score, metadata: match.metadata }];
        });
      } catch (error) {
        throw wrapExternalError(error, "VECTOR_STORE", "Vector search failed");
      }
    },
    async fetchByIds(ids) {
      if (!index.fetch || ids.length === 0) return [];
      try {
        const response = await index.fetch({ ids: [...ids], namespace });
        return Object.values(response.records ?? {}).flatMap((record): SearchMatch[] => {
          if (!record?.id) return [];
          return [{ id: record.id, score: 0, metadata: record.metadata }];
        });
      } catch (error) {
        throw wrapExternalError(error, "VECTOR_STORE", "Vector fetch failed");
      }
    },
  };
}

export function createPineconeClient(apiKey: string): Pinecone {
  return new Pinecone({ apiKey });
}

/** Describe the index and bind the configured namespace. Does not create an index. */
export async function createKnowledgeVectorClient(
  client: Pinecone,
  config: KnowledgeConfig,
): Promise<KnowledgeVectorClient> {
  let description: IndexModel;
  try {
    description = await client.describeIndex(config.pineconeIndex);
  } catch (error) {
    if (error instanceof Errors.PineconeNotFoundError) {
      throw new KnowledgeError(
        "CONFIGURATION",
        `Pinecone index "${config.pineconeIndex}" was not found. Create it with npm run pinecone:create-index. The application does not create indexes automatically.`,
      );
    }
    throw wrapExternalError(error, "VECTOR_STORE", "Pinecone index lookup failed");
  }
  assertIndexCompatible(description, config.embeddingDimensions);
  const index = client.index<KnowledgeMetadata>({
    name: config.pineconeIndex,
    namespace: config.pineconeNamespace,
  });
  return bindVectorIndex(index, config);
}

export function vectorIdForChunk(
  sourceHash: string,
  chunkIndex: number,
): string {
  return buildVectorId(KNOWLEDGE_SOURCE_ID, sourceHash, chunkIndex);
}
