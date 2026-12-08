import type { ChatIntent } from "@/lib/chat/intents";

/**
 * Internal answer shapes. These stay off the HTTP contract in `contract.ts`.
 * The live route returns `{ success, reply }` and copies `text` into `reply`.
 */
type ReplyBase = {
  text: string;
};

export type InformationalResponse = ReplyBase & {
  kind: "informational";
  intent: ChatIntent;
};

export type LeadCollectionResponse = ReplyBase & {
  kind: "lead_collection";
  intent: "CONTACT_REQUEST";
};

export type MeetingRequestResponse = ReplyBase & {
  kind: "meeting_request";
  intent: "MEETING_REQUEST";
};

export type UnknownInformationResponse = ReplyBase & {
  kind: "unknown_information";
  intent: ChatIntent;
};

export type OutOfScopeResponse = ReplyBase & {
  kind: "out_of_scope";
  intent: "OUT_OF_SCOPE";
};

export type ClarificationResponse = ReplyBase & {
  kind: "clarification";
  intent: "UNKNOWN";
};

export type AssistantResponse =
  | InformationalResponse
  | LeadCollectionResponse
  | MeetingRequestResponse
  | UnknownInformationResponse
  | OutOfScopeResponse
  | ClarificationResponse;

/** The visitor-facing sentence. The HTTP layer can place this string in `reply`. */
export function formatAssistantReply(response: AssistantResponse): string {
  return response.text;
}
