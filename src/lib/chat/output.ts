/**
 * Turns one installed-SDK chat message into visitor text.
 * LangChain's ChatOpenAI.invoke returns an AIMessage. Completions responses
 * put the OpenAI `finish_reason` on `response_metadata`, plus
 * `normalized_finish_reason` (`stop`, `length`, `content_filter`, `refusal`,
 * `tool_call`). Responses-API messages use the raw status (`completed`,
 * `incomplete`) in `finish_reason` and the same normalized field.
 * A refusal is `additional_kwargs.refusal` or a content block `{ type: "refusal" }`.
 * Reasoning blocks are ignored and are never returned to the visitor.
 */

import { companyInfo } from "@/data/site";

export type OutputProblem = "empty" | "whitespace" | "malformed" | "refusal" | "truncated";

export type ParsedChatOutput =
  | { ok: true; text: string }
  | { ok: false; problem: OutputProblem };

/** Approved contact line. Uses the published company email and phone. */
export function contactFollowUp(): string {
  return `If you want to talk it through with us, email ${companyInfo.email} or call ${companyInfo.phone}.`;
}

function withoutContactTeamPrompt(text: string): string {
  return text
    .replace(/,?\s*or provide your details by clicking Contact Team above\.?/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

const CONTACT_TOPIC =
  /\b(?:contact(?:ing)?|connect(?:ing)?|reach(?:ing)?)\b(?:\s+\w+){0,4}\bteam\b|\bcontact form\b|\bget in touch\b|\bconnect by email\b/i;

function isWebsiteContactRedirect(sentence: string): boolean {
  const sendsVisitorToTheSite =
    /\b(?:check|visit|see|look at|go to)\b/i.test(sentence) &&
    /\b(?:website|site)\b/i.test(sentence) &&
    /\b(?:contact|details|instruction)\b/i.test(sentence);
  return (
    sendsVisitorToTheSite ||
    /\bwebsite directly\b/i.test(sentence) ||
    /\bcontact details\b/i.test(sentence) ||
    /\bfurther instructions\b/i.test(sentence) ||
    /\breach the team through the contact form\b/i.test(sentence)
  );
}

/**
 * Keeps the reply's explanation, removes "check the website" contact guidance,
 * and adds the approved contact line when the reply is about reaching the team.
 */
function guideLine(line: string): { line: string; removedRedirect: boolean } {
  const trimmed = line.trim();
  if (!trimmed) return { line, removedRedirect: false };
  if (/^\s*(?:\d+\.|[-*])\s/.test(line)) {
    if (isWebsiteContactRedirect(trimmed)) return { line: "", removedRedirect: true };
    return { line, removedRedirect: false };
  }
  const sentences = trimmed
    .split(/(?<=[.!?])[ \t]+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const kept = sentences.filter((sentence) => !isWebsiteContactRedirect(sentence));
  const indent = line.match(/^\s*/)?.[0] ?? "";
  return { line: kept.length > 0 ? `${indent}${kept.join(" ")}` : "", removedRedirect: kept.length !== sentences.length };
}

export function applyApprovedContactGuidance(text: string): string {
  const cleaned = withoutContactTeamPrompt(text);
  const approved = contactFollowUp();
  let removedRedirect = false;
  const lines = cleaned.split("\n").map((line) => {
    const guided = guideLine(line);
    if (guided.removedRedirect) removedRedirect = true;
    return guided.line;
  });
  let result = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (result.includes(approved)) return result;
  if (removedRedirect || CONTACT_TOPIC.test(cleaned)) {
    const separator = result.includes("\n") ? "\n\n" : " ";
    result = result ? `${result}${separator}${approved}` : approved;
  }
  return result;
}

/**
 * Turn "1. First step. 2. Second step." into a Markdown list.
 * Leaves a list that is already one item per line, and leaves decimals and dates.
 */
export function normalizeListLayout(text: string): string {
  const blocks = text.split(/(\n{2,})/);
  return blocks
    .map((block) => (/^\n+$/.test(block) ? block : normalizeListParagraph(block)))
    .join("");
}

/** A bullet that starts a labeled item, not a hyphen inside cross-platform or e-commerce. */
const INLINE_BULLET =
  /(?:^|[ \t])([-*•])[ \t]+(?=(?:\*\*)?[A-Z][A-Za-z0-9+.#-]*(?:[ \t]+[A-Z][A-Za-z0-9+.#-]*){0,5}:)/g;

const BOLD_LABEL = /\*\*[A-Z][^:*\n]{1,40}:\*\*/g;

function lineStart(text: string, index: number): boolean {
  const before = text.slice(0, index);
  return before.trim() === "" || before.endsWith("\n");
}

function splitMarkedItems(paragraph: string, pattern: RegExp, toItem: (raw: string) => string): string | null {
  const hits = [...paragraph.matchAll(pattern)];
  if (hits.length < 2 || hits[0].index === undefined) return null;
  if (hits.every((hit) => lineStart(paragraph, hit.index ?? 0))) return null;
  const start = hits[0].index + (paragraph[hits[0].index] === " " || paragraph[hits[0].index] === "\t" ? 1 : 0);
  const intro = paragraph.slice(0, start).trim();
  const items = hits.map((hit, index) => {
    const from = hit.index ?? 0;
    const to = index + 1 < hits.length ? (hits[index + 1].index ?? paragraph.length) : paragraph.length;
    return toItem(paragraph.slice(from, to).trim());
  });
  const list = items.join("\n");
  return intro ? `${intro}\n\n${list}` : list;
}

function asBullet(raw: string): string {
  return raw.replace(/^[ \t]*[-*•][ \t]+/, "- ").replace(/^•[ \t]+/, "- ");
}

function splitInlineBullets(paragraph: string): string | null {
  return splitMarkedItems(paragraph, INLINE_BULLET, asBullet);
}

function splitBoldLabels(paragraph: string): string | null {
  const labels = [...paragraph.matchAll(BOLD_LABEL)];
  if (labels.length < 2 || labels.some((label) => label.index === undefined)) return null;
  const alreadyBulleted = paragraph.split("\n").filter((line) => /^\s*[-*]\s+\*\*/.test(line)).length;
  if (alreadyBulleted >= labels.length) return null;
  if (labels.every((label) => lineStart(paragraph, label.index ?? 0))) return null;
  const start = labels[0].index ?? 0;
  const intro = paragraph.slice(0, start).trim().replace(/[-–—:;]\s*$/, "").trim();
  const items = labels.map((label, index) => {
    const from = label.index ?? 0;
    const to = index + 1 < labels.length ? (labels[index + 1].index ?? paragraph.length) : paragraph.length;
    const body = paragraph.slice(from, to).trim().replace(/^\s*[-–—]\s*/, "");
    return `- ${body}`;
  });
  const list = items.join("\n");
  return intro ? `${intro}\n\n${list}` : list;
}

function splitInlineNumbers(paragraph: string): string | null {
  if (/\n\s*\d+\.\s/.test(paragraph)) return null;
  const pattern = /(?:^|\s)(\d+)\.\s+(?=[A-Z])/g;
  const hits = [...paragraph.matchAll(pattern)];
  if (hits.length < 2 || hits[0].index === undefined) return null;
  const numbers = hits.map((hit) => Number(hit[1]));
  const consecutive = numbers[0] === 1 && numbers.every((number, index) => number === index + 1);
  if (!consecutive) return null;
  const start = hits[0].index + (paragraph[hits[0].index] === " " ? 1 : 0);
  const intro = paragraph.slice(0, start).trim();
  const items = hits.map((hit, index) => {
    const from = hit.index ?? 0;
    const to = index + 1 < hits.length ? (hits[index + 1].index ?? paragraph.length) : paragraph.length;
    return paragraph.slice(from, to).trim();
  });
  const list = items.join("\n");
  return intro ? `${intro}\n\n${list}` : list;
}

function normalizeListParagraph(paragraph: string): string {
  const bullets = paragraph.replace(/(^|\n)[ \t]*•[ \t]+/g, "$1- ");
  const listed = splitInlineBullets(bullets) ?? bullets;
  const labeled = listed
    .split("\n")
    .map((line) => splitBoldLabels(line) ?? line)
    .join("\n");
  return splitInlineNumbers(labeled) ?? labeled;
}

export const OUT_OF_SCOPE_REPLY =
  "We are CodeYourLogic. Ask us about our software development services, how a project starts, or how to reach our team.";

export const CLARIFICATION_REPLY =
  "Could you say a little more about what you want to know? For example, a service, a technology, a price question, or how to contact the team.";

export const MISSING_CONTEXT_REPLY =
  `I don't have that information in the company knowledge I can use. ${contactFollowUp()}`;

export const CALLBACK_TIME_UNAVAILABLE =
  `I cannot confirm the exact time our team will contact you. That timing is not stated as a confirmed callback commitment in the company information I can use. ${contactFollowUp()}`;

export const REFUSAL_REPLY =
  `I can only help with public questions about CodeYourLogic, and I can't follow that request. ${contactFollowUp()}`;

export const EMPTY_MODEL_REPLY =
  "I couldn't produce an answer from the company information. Please try again.";

export const TRUNCATED_REPLY =
  "The answer was cut off before it was complete, so I didn't send a partial answer. Please ask a more specific question.";

export const MODEL_REFUSAL_REPLY =
  "I can't answer that request. I can help with public questions about CodeYourLogic.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function hasRefusal(message: Record<string, unknown>): boolean {
  const extra = isRecord(message.additional_kwargs) ? message.additional_kwargs : {};
  if (textField(extra, "refusal").trim()) return true;
  const content = message.content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      isRecord(block) &&
      block.type === "refusal" &&
      (typeof block.refusal !== "string" || block.refusal.trim().length > 0),
  );
}

type CompletionState = "complete" | "truncated" | "refusal" | "unusable" | "unspecified";

function completionState(message: Record<string, unknown>): CompletionState {
  const meta = isRecord(message.response_metadata) ? message.response_metadata : {};
  const normalized = textField(meta, "normalized_finish_reason");
  const finish = textField(meta, "finish_reason");
  if (
    normalized === "refusal" ||
    normalized === "content_filter" ||
    finish === "content_filter"
  ) {
    return "refusal";
  }
  if (normalized === "tool_call" || finish === "tool_calls" || finish === "function_call") {
    return "unusable";
  }
  if (normalized === "error" || finish === "failed") return "unusable";
  if (
    normalized === "length" ||
    finish === "length" ||
    finish === "incomplete" ||
    normalized === "incomplete"
  ) {
    return "truncated";
  }
  if (normalized === "stop" || finish === "stop" || finish === "completed" || normalized === "completed") {
    return "complete";
  }
  if (!normalized && !finish) return "unspecified";
  return "unusable";
}

/** Pull visitor-visible text. Returns null when the content shape is not usable. */
function extractText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (content === undefined) return null;
  if (!Array.isArray(content)) return null;
  if (content.length === 0) return "";

  let text = "";
  let sawText = false;
  for (const block of content) {
    if (typeof block === "string") {
      text += block;
      sawText = true;
      continue;
    }
    if (!isRecord(block)) return null;
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
      sawText = true;
      continue;
    }
    if (
      block.type === "reasoning" ||
      block.type === "reasoning_content" ||
      block.type === "refusal"
    ) {
      continue;
    }
    return null;
  }
  if (!sawText) return "";
  return text;
}

export function parseChatModelOutput(message: unknown): ParsedChatOutput {
  if (!isRecord(message)) return { ok: false, problem: "malformed" };
  if (hasRefusal(message) || completionState(message) === "refusal") {
    return { ok: false, problem: "refusal" };
  }
  const state = completionState(message);
  if (state === "truncated") return { ok: false, problem: "truncated" };
  if (state === "unusable") return { ok: false, problem: "malformed" };

  const text = extractText(message.content);
  if (text === null) return { ok: false, problem: "malformed" };
  if (text.length === 0) return { ok: false, problem: "empty" };
  if (text.trim().length === 0) return { ok: false, problem: "whitespace" };
  return { ok: true, text: text.trim() };
}

export function replyForOutputProblem(problem: OutputProblem): string {
  if (problem === "truncated") return TRUNCATED_REPLY;
  if (problem === "refusal") return MODEL_REFUSAL_REPLY;
  return EMPTY_MODEL_REPLY;
}
