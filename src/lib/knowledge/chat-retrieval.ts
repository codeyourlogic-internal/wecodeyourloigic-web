import { MAX_TOP_K } from "@/lib/knowledge/config";
import { retrieveKnowledge, type RetrievalDependencies } from "@/lib/knowledge/retriever";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";
import { buildVectorId } from "@/lib/knowledge/vector-ids";
import { KNOWLEDGE_SOURCE_ID } from "@/lib/knowledge/config";

/** Chat retrieval looks at the existing maximum candidate count, then keeps three excerpts. */
export const CHAT_CANDIDATE_K = MAX_TOP_K;
export const CHAT_EXCERPT_LIMIT = 3;

const SERVICE_PARAPHRASE =
  /\b(?:kind of work|what work does|work does (?:your|the) team|team take on|work do you take on)\b/i;
const ENGINEER_COUNT =
  /\b(?:how many engineers|engineer count|how many (?:people|staff|employees) (?:work|are there)|team size)\b/i;
const PROJECT_LIST =
  /\b(?:what projects|projects have you|your projects|featured work|portfolio)\b/i;

const SERVICE_QUERY = "What services does CodeYourLogic provide?";
const ENGINEER_QUERY = "published figures team size engineers";
const PROJECT_QUERY = "Portfolio and published work";

export type ChatRetrievalDependencies = RetrievalDependencies & {
  fetchByIds?: (ids: readonly string[]) => Promise<RetrievedChunk[]>;
};

export function selectiveQuery(question: string): string | null {
  const text = question.replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (SERVICE_PARAPHRASE.test(text) && !/\bservices?\b/i.test(text)) return SERVICE_QUERY;
  if (ENGINEER_COUNT.test(text)) return ENGINEER_QUERY;
  if (PROJECT_LIST.test(text) && !/\bhow long\b/i.test(text)) return PROJECT_QUERY;
  return null;
}

/**
 * Standalone turns search with the visitor question, or a selective rewrite
 * supported by retrieval measurement. Follow-ups may still use the planner query
 * so a pronoun can name the earlier subject.
 */
export function primaryRetrievalQuery(input: {
  message: string;
  historyLength: number;
  topicRelation: string;
  searchQuery: string | null;
}): string {
  const message = input.message.replace(/\s+/g, " ").trim();
  const followUp =
    input.historyLength > 0 && (input.topicRelation === "continue" || input.topicRelation === "correct");
  if (followUp && input.searchQuery?.trim()) return input.searchQuery.trim();
  return selectiveQuery(message) ?? message;
}

export function multiPartQueries(question: string): [string, string] | null {
  const text = question.replace(/\s+/g, " ").trim();
  const commaAnd = text.match(/^(.*?),\s+and\s+(.+)$/i);
  const plainAnd = text.match(/^(.*\?)\s+and\s+(.+)$/i);
  const left = (commaAnd?.[1] ?? plainAnd?.[1] ?? "").trim();
  const right = (commaAnd?.[2] ?? plainAnd?.[2] ?? "").trim();
  if (!left || !right) return null;
  if (!looksLikeQuestionPart(left) || !looksLikeQuestionPart(right)) return null;
  return [asQuestion(left), asQuestion(right)];
}

const NON_KNOWLEDGE_PART =
  /\b(?:meet|meeting|schedule|consultation|call me|contact|email|phone|tomorrow|availability|available at)\b/i;

function looksLikeQuestionPart(part: string): boolean {
  if (NON_KNOWLEDGE_PART.test(part)) return false;
  return /\b(?:what|which|how|do|does|can|could|are|is|will|would)\b/i.test(part);
}

function asQuestion(part: string): string {
  const trimmed = part.replace(/[?]+$/g, "").trim();
  return `${trimmed}?`;
}

export function mergeRetrievedById(groups: readonly (readonly RetrievedChunk[])[]): RetrievedChunk[] {
  const seen = new Set<string>();
  const merged: RetrievedChunk[] = [];
  for (const group of groups) {
    for (const chunk of group) {
      if (!chunk.id || seen.has(chunk.id)) continue;
      seen.add(chunk.id);
      merged.push(chunk);
    }
  }
  return merged;
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9+]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 2 && !STOP.has(token));
}

const STOP = new Set([
  "the",
  "and",
  "for",
  "you",
  "your",
  "does",
  "did",
  "are",
  "was",
  "were",
  "with",
  "from",
  "that",
  "this",
  "have",
  "has",
  "had",
  "what",
  "which",
  "how",
  "can",
  "could",
  "would",
  "will",
  "about",
  "any",
  "our",
  "their",
]);

const SYNONYMS: Record<string, string[]> = {
  web: ["website", "websites"],
  website: ["web", "websites"],
  websites: ["web", "website"],
  technologies: ["technology", "stack", "tools"],
  technology: ["technologies", "stack"],
  engineers: ["engineer", "team"],
  projects: ["project", "portfolio", "featured"],
  cost: ["price", "fee", "proposal"],
  services: ["service", "offerings"],
};

function expandedTokens(text: string): Set<string> {
  const found = new Set(tokens(text));
  for (const token of [...found]) {
    for (const extra of SYNONYMS[token] ?? []) found.add(extra);
  }
  return found;
}

export function overlapScore(question: string, text: string): number {
  const asked = expandedTokens(question);
  const excerpt = expandedTokens(text);
  let hits = 0;
  for (const token of asked) {
    if (excerpt.has(token)) hits += 1;
  }
  return hits;
}

function adjacent(left: RetrievedChunk, right: RetrievedChunk): boolean {
  return left.sourceHash === right.sourceHash && Math.abs(left.chunkIndex - right.chunkIndex) === 1;
}

function overlappingText(left: RetrievedChunk, right: RetrievedChunk): boolean {
  const a = left.text.replace(/\s+/g, " ").trim();
  const b = right.text.replace(/\s+/g, " ").trim();
  if (!a || !b) return false;
  const window = Math.min(40, a.length, b.length);
  return a === b || b.includes(a.slice(-window)) || a.includes(b.slice(0, window));
}

/**
 * Keep overlapping excerpts and adjacent continuation. Drop a neighbor only when
 * it adds no question overlap. Fill remaining slots from the ranked list.
 */
export function selectExcerpts(chunks: readonly RetrievedChunk[], question: string): RetrievedChunk[] {
  if (chunks.length <= CHAT_EXCERPT_LIMIT) return [...chunks];
  const scored = chunks.map((chunk) => ({ chunk, overlap: overlapScore(question, chunk.text) }));
  const selected: RetrievedChunk[] = [];
  for (const item of scored) {
    if (selected.length >= CHAT_EXCERPT_LIMIT) break;
    if (item.overlap > 0) selected.push(item.chunk);
  }
  for (const item of scored) {
    if (selected.length >= CHAT_EXCERPT_LIMIT) break;
    if (selected.some((kept) => kept.id === item.chunk.id)) continue;
    const continuation = selected.some(
      (kept) =>
        adjacent(kept, item.chunk) &&
        overlapScore(question, kept.text) > 0 &&
        (overlappingText(kept, item.chunk) || /portfolio|featured work/i.test(kept.text) || item.overlap > 0),
    );
    const redundantNeighbor =
      item.overlap === 0 &&
      selected.some((kept) => overlappingText(kept, item.chunk)) &&
      !continuation;
    if (redundantNeighbor && selected.some((kept) => overlapScore(question, kept.text) > 0)) continue;
    selected.push(item.chunk);
  }
  return keepPortfolioContinuation(selected, chunks, question).sort(
    (left, right) => right.score - left.score || left.chunkIndex - right.chunkIndex,
  );
}

function keepPortfolioContinuation(
  selected: RetrievedChunk[],
  candidates: readonly RetrievedChunk[],
  question: string,
): RetrievedChunk[] {
  if (!PROJECT_LIST.test(question) && !/\bportfolio\b/i.test(question)) return selected;
  const start = selected.find((chunk) => /portfolio|featured work/i.test(chunk.text));
  if (!start) return selected;
  const result = [...selected];
  const chain = new Set<string>([start.id]);
  let current = start;
  for (let step = 0; step < 3; step += 1) {
    const next = candidates.find(
      (chunk) => chunk.sourceHash === current.sourceHash && chunk.chunkIndex === current.chunkIndex + 1,
    );
    if (!next) break;
    if (result.some((item) => item.id === next.id)) {
      chain.add(next.id);
      current = next;
      continue;
    }
    if (result.length < CHAT_EXCERPT_LIMIT) {
      result.push(next);
    } else {
      const replaceAt = [...result.keys()].reverse().find((index) => !chain.has(result[index]!.id));
      if (replaceAt === undefined) break;
      result[replaceAt] = next;
    }
    chain.add(next.id);
    current = next;
  }
  return result;
}

const GENERIC_PART_TOKENS = new Set(["build", "make", "develop", "provide", "offer", "use", "work", "need", "team"]);

export function partCovered(part: string, chunks: readonly RetrievedChunk[]): boolean {
  if (/\bwebsites?\b/i.test(part)) {
    return chunks.some((chunk) => /\b(?:websites?|web development)\b/i.test(chunk.text));
  }
  const asked = tokens(part).filter((token) => !GENERIC_PART_TOKENS.has(token));
  if (asked.length === 0) return chunks.some((chunk) => overlapScore(part, chunk.text) > 0);
  return chunks.some((chunk) => {
    const excerpt = expandedTokens(chunk.text);
    return asked.some((token) => excerpt.has(token));
  });
}

export function excerptsSupportQuestion(question: string, chunks: readonly RetrievedChunk[]): boolean {
  if (chunks.length === 0) return false;
  const evidence = chunks.map((chunk) => chunk.text).join("\n");
  if (ENGINEER_COUNT.test(question)) {
    return /\bengineers?\b/i.test(evidence) && /\b\d+\+?\b/.test(evidence);
  }
  if (PROJECT_LIST.test(question) && !/\bhow long\b/i.test(question)) {
    return /\b(?:portfolio|featured work|featured projects?|case-study)\b/i.test(evidence);
  }
  if (SERVICE_PARAPHRASE.test(question)) {
    return /\b(?:services?|web development|mobile development|offerings?)\b/i.test(evidence);
  }
  return true;
}

export async function retrieveChatKnowledge(
  question: string,
  dependencies: ChatRetrievalDependencies,
): Promise<RetrievalResult> {
  const result = await retrieveKnowledge(question, dependencies, { topK: CHAT_CANDIDATE_K });
  if (!dependencies.fetchByIds || result.chunks.length === 0) return result;
  const expanded = await expandContinuation(result.chunks, dependencies.fetchByIds);
  return { ...result, chunks: expanded };
}

async function expandContinuation(
  chunks: readonly RetrievedChunk[],
  fetchByIds: (ids: readonly string[]) => Promise<RetrievedChunk[]>,
): Promise<RetrievedChunk[]> {
  const merged = [...chunks];
  const seen = new Set(chunks.map((chunk) => chunk.id));
  const continued = new Set<string>();
  for (let step = 0; step < 3; step += 1) {
    const wanted: string[] = [];
    for (const chunk of merged) {
      const nextId = buildVectorId(KNOWLEDGE_SOURCE_ID, chunk.sourceHash, chunk.chunkIndex + 1);
      if (!seen.has(nextId)) wanted.push(nextId);
    }
    if (wanted.length === 0) break;
    const fetched = await fetchByIds(wanted);
    let added = 0;
    for (const chunk of fetched) {
      if (seen.has(chunk.id)) continue;
      const previous = merged.find(
        (item) => item.sourceHash === chunk.sourceHash && item.chunkIndex === chunk.chunkIndex - 1,
      );
      if (
        !previous ||
        !(
          overlappingText(previous, chunk) ||
          /portfolio|featured work/i.test(previous.text) ||
          continued.has(previous.id)
        )
      ) {
        continue;
      }
      seen.add(chunk.id);
      continued.add(chunk.id);
      merged.push(chunk);
      added += 1;
    }
    if (added === 0) break;
  }
  return merged;
}
