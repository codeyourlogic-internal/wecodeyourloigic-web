import type { AssistantResponse } from "@/lib/chat/assistant-response";
import { formatAssistantReply } from "@/lib/chat/assistant-response";
import { replyIntroducesUnsupportedClaim } from "@/lib/chat/claim-check";
import { detectChatIntent, type IntentAction, type IntentDecision } from "@/lib/chat/intent-detection";
import type { GroundedPrompt } from "@/lib/chat/prompts";
import { buildGroundedPrompt } from "@/lib/chat/prompts";
import {
  applyApprovedContactGuidance,
  CLARIFICATION_REPLY,
  MISSING_CONTEXT_REPLY,
  OUT_OF_SCOPE_REPLY,
  REFUSAL_REPLY,
  parseChatModelOutput,
  replyForOutputProblem,
} from "@/lib/chat/output";
import type { ChatIntent } from "@/lib/chat/intents";
import { KnowledgeError } from "@/lib/knowledge/errors";
import type { RetrievalResult } from "@/lib/knowledge/types";

/**
 * Provider failures become this error. The message is fixed so a raw provider
 * body, stack, or key cannot be copied into the HTTP response or the log line.
 */
export class ChatRuntimeError extends Error {
  constructor() {
    super("Chat model request failed.");
    this.name = "ChatRuntimeError";
  }
}

export type ChatTurnAction = IntentAction | "missing_context" | "unusable_model_output";

export type ChatAnswer = {
  reply: string;
  action: ChatTurnAction;
  assistant: AssistantResponse;
};

export type ChatOrchestratorDependencies = {
  retrieve: (question: string) => Promise<RetrievalResult>;
  complete: (prompt: GroundedPrompt) => Promise<unknown>;
};

function assistantFor(intent: ChatIntent, text: string, action: ChatTurnAction): AssistantResponse {
  if (action === "out_of_scope") return { kind: "out_of_scope", intent: "OUT_OF_SCOPE", text };
  if (action === "ask_clarification") return { kind: "clarification", intent: "UNKNOWN", text };
  if (action === "missing_context" || action === "unusable_model_output" || action === "refuse") {
    return { kind: "unknown_information", intent, text };
  }
  if (intent === "CONTACT_REQUEST") return { kind: "lead_collection", intent: "CONTACT_REQUEST", text };
  if (intent === "MEETING_REQUEST") return { kind: "meeting_request", intent: "MEETING_REQUEST", text };
  return { kind: "informational", intent, text };
}

function finish(action: ChatTurnAction, intent: ChatIntent, text: string): ChatAnswer {
  const visible = action === "ask_clarification" ? text : applyApprovedContactGuidance(text);
  const assistant = assistantFor(intent, visible, action);
  return { reply: formatAssistantReply(assistant), action, assistant };
}

function earlyReply(decision: IntentDecision): ChatAnswer | null {
  if (decision.action === "out_of_scope") {
    return finish(decision.action, decision.intent, OUT_OF_SCOPE_REPLY);
  }
  if (decision.action === "ask_clarification") {
    return finish(decision.action, decision.intent, CLARIFICATION_REPLY);
  }
  if (decision.action === "refuse") {
    return finish(decision.action, decision.intent, REFUSAL_REPLY);
  }
  return null;
}

/**
 * One visitor turn. Company questions call the injected Phase 9 retriever.
 * Cosine scores are not filtered: this index uses cosine, and Phase 9 stores
 * the raw Pinecone score with no calibrated cutoff. Empty retrieval does not
 * call the chat model. Retrieved text is sent only as untrusted excerpts.
 */
export async function answerVisitorQuestion(
  message: string,
  dependencies: ChatOrchestratorDependencies,
): Promise<ChatAnswer> {
  const decision = detectChatIntent(message);
  const early = earlyReply(decision);
  if (early) return early;

  let retrieved: RetrievalResult;
  try {
    retrieved = await dependencies.retrieve(message);
  } catch (error) {
    if (error instanceof KnowledgeError) throw error;
    throw new ChatRuntimeError();
  }
  if (retrieved.chunks.length === 0) {
    return finish("missing_context", decision.intent, MISSING_CONTEXT_REPLY);
  }

  const prompt = buildGroundedPrompt({
    question: retrieved.question,
    chunks: retrieved.chunks,
  });
  let raw: unknown;
  try {
    raw = await dependencies.complete(prompt);
  } catch (error) {
    if (error instanceof KnowledgeError) throw error;
    throw new ChatRuntimeError();
  }

  const parsed = parseChatModelOutput(raw);
  if (!parsed.ok) {
    return finish("unusable_model_output", decision.intent, replyForOutputProblem(parsed.problem));
  }
  if (replyIntroducesUnsupportedClaim(parsed.text, retrieved.chunks.map((item) => item.text))) {
    return finish("missing_context", decision.intent, MISSING_CONTEXT_REPLY);
  }
  return finish(decision.action, decision.intent, parsed.text);
}
