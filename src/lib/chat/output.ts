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
import { CONTACT_TEAM_LABEL } from "@/lib/chat/contract";

export type OutputProblem = "empty" | "whitespace" | "malformed" | "refusal" | "truncated";

export type ParsedChatOutput =
  | { ok: true; text: string }
  | { ok: false; problem: OutputProblem };

/** Contact details shared by the limit, out-of-scope, and privacy replies. */
export function contactFollowUp(capitalize = true): string {
  const lead = capitalize ? "You" : "you";
  return `${lead} can connect by email at ${companyInfo.email}, call ${companyInfo.phone} or Provide your details by clicking ${CONTACT_TEAM_LABEL} above.`;
}

export const OUT_OF_SCOPE_REPLY =
  `I can answer questions about CodeYourLogic, including services, technologies, and how to reach the team. I can't help with that topic. For further details, ${contactFollowUp(false)}`;

export const CLARIFICATION_REPLY =
  "Could you say a little more about what you want to know? For example, a service, a technology, a price question, or how to contact the team.";

export const MISSING_CONTEXT_REPLY =
  "I don't have that information in the company knowledge I can use. You can ask a more specific question or reach the team through the contact form.";

export const REFUSAL_REPLY =
  `I can only help with public questions about CodeYourLogic, and I can't follow that request. For further details, ${contactFollowUp(false)}`;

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
