/** Deterministic vector ids. A retry upserts the same ids instead of adding duplicates. */
export function buildVectorId(
  sourceId: string,
  sourceHash: string,
  chunkIndex: number,
): string {
  return `${sourceId}:${sourceHash}:${chunkIndex}`;
}

export function readVectorId(
  id: string,
  sourceId: string,
): { sourceHash: string; chunkIndex: number } | null {
  const prefix = `${sourceId}:`;
  if (!id.startsWith(prefix)) return null;
  const rest = id.slice(prefix.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const sourceHash = rest.slice(0, separator);
  const chunkIndex = Number(rest.slice(separator + 1));
  if (!sourceHash || !Number.isInteger(chunkIndex) || chunkIndex < 0) return null;
  return { sourceHash, chunkIndex };
}

/**
 * Ids to remove after a newer upsert.
 * Ids for other sources are ignored even if a list call returns them.
 */
export function selectObsoleteVectorIds(
  ids: string[],
  sourceId: string,
  keepHash: string,
  keepCount: number,
): string[] {
  return ids.filter((id) => {
    const parsed = readVectorId(id, sourceId);
    if (!parsed) return false;
    if (parsed.sourceHash !== keepHash) return true;
    return parsed.chunkIndex >= keepCount;
  });
}
