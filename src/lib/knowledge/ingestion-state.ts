import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { KnowledgeError } from "@/lib/knowledge/errors";

/**
 * Local ingestion state lives outside source code.
 * It records this machine's last successful hash. It is not copied to other
 * machines and it is not proof that a remote Pinecone index is empty.
 * A missing file is handled by listing remote ids for this source.
 */
export const DEFAULT_INGESTION_STATE_PATH = join(
  process.cwd(),
  ".data",
  "knowledge-ingestion-state.json",
);

export type IngestionPending = {
  hash: string;
  upserted: boolean;
  chunkCount: number;
};

export type IngestionState = {
  version: 1;
  sourceId: string;
  sourceDocument: string;
  successfulHash: string | null;
  ingestedAt: string | null;
  pending: IngestionPending | null;
};

export type IngestionStateStore = {
  read(): Promise<IngestionState | null>;
  write(state: IngestionState): Promise<void>;
};

function isPending(value: unknown): value is IngestionPending {
  if (!value || typeof value !== "object") return false;
  const pending = value as IngestionPending;
  return (
    typeof pending.hash === "string" &&
    typeof pending.upserted === "boolean" &&
    Number.isInteger(pending.chunkCount) &&
    pending.chunkCount >= 0
  );
}

export function parseIngestionState(raw: string): IngestionState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KnowledgeError(
      "CONFIGURATION",
      "Ingestion state file is unreadable. It was not treated as an empty index.",
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new KnowledgeError(
      "CONFIGURATION",
      "Ingestion state file is unreadable. It was not treated as an empty index.",
    );
  }
  const state = parsed as IngestionState;
  const hashOk = state.successfulHash === null || typeof state.successfulHash === "string";
  const timeOk = state.ingestedAt === null || typeof state.ingestedAt === "string";
  const pendingOk = state.pending === null || isPending(state.pending);
  if (
    state.version !== 1 ||
    typeof state.sourceId !== "string" ||
    typeof state.sourceDocument !== "string" ||
    !hashOk ||
    !timeOk ||
    !pendingOk
  ) {
    throw new KnowledgeError(
      "CONFIGURATION",
      "Ingestion state file is unreadable. It was not treated as an empty index.",
    );
  }
  return state;
}

function isEnoent(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT",
  );
}

export async function readIngestionState(
  filePath: string,
): Promise<IngestionState | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return parseIngestionState(raw);
  } catch (error) {
    if (error instanceof KnowledgeError) throw error;
    if (isEnoent(error)) return null;
    throw new KnowledgeError(
      "CONFIGURATION",
      "Ingestion state file could not be read. It was not treated as an empty index.",
    );
  }
}

/** Write a temp file in the same directory, then replace the destination. */
export async function writeIngestionState(
  filePath: string,
  state: IngestionState,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  try {
    await rename(tempPath, filePath);
  } catch {
    await unlink(filePath).catch(() => undefined);
    await rename(tempPath, filePath);
  }
}

export function createFileIngestionState(filePath: string): IngestionStateStore {
  return {
    read: () => readIngestionState(filePath),
    write: (state) => writeIngestionState(filePath, state),
  };
}
