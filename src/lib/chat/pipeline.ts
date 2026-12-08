import type { AssistantResponse } from "@/lib/chat/assistant-response";
import type { IntentResult } from "@/lib/chat/intents";
import type { LeadRecord } from "@/lib/chat/lead";

/**
 * Stage vocabulary for a chatbot turn.
 * Request validation lives in `parse-request.ts`.
 * The live route calls `answerVisitorQuestion` in `orchestrate.ts`, which
 * classifies intent, reuses the Phase 9 retriever, and returns `assistant.text`
 * as the HTTP `reply`. These types are not a second pipeline.
 */

/** 1. Request validation. The trimmed message from `parseChatRequest`. */
export type ValidatedChatMessage = {
  message: string;
};

/** 2. Intent handling. Filled when classification exists. */
export type IntentStageResult = IntentResult;

/**
 * 3. Knowledge retrieval.
 * `not_connected` is the only honest result until company knowledge is approved.
 */
export type KnowledgeLookup =
  | { status: "not_connected" }
  | { status: "found"; excerpts: Array<{ id: string; text: string }> };

/** 4. Response generation. An internal answer, not the HTTP body. */
export type GeneratedResponse = AssistantResponse;

/** 5. Lead management. A record in memory only; nothing is stored or emailed. */
export type ManagedLead = LeadRecord;

/**
 * 6. Response formatting reads `assistant.text` through `formatAssistantReply`.
 * That string is what `{ success: true, reply }` can carry later.
 */
export type PreparedChatTurn = {
  message: ValidatedChatMessage;
  intent: IntentStageResult | null;
  knowledge: KnowledgeLookup | null;
  assistant: GeneratedResponse | null;
  lead: ManagedLead | null;
};
