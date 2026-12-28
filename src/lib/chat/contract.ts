/** Shared chat API limits and response contract. No server-only imports. */

export const MAX_MESSAGE_LENGTH = 2000;
export const MAX_REQUEST_BODY_BYTES = 16_384;
export const SESSION_MESSAGE_LIMIT = 20 as const;

export const CONTACT_PATH = "/contact/" as const;

/** Shown in chat replies and rendered as the contact button. */
export const CONTACT_TEAM_LABEL = "Contact Team";

export type ChatSessionContact = {
  email: string;
  phone: string;
  path: typeof CONTACT_PATH;
};

export type ChatSessionMeta = {
  limit: typeof SESSION_MESSAGE_LIMIT;
  used: number;
  remaining: number;
  limitReached: boolean;
  contact?: ChatSessionContact;
};

/**
 * Historical placeholder. The live route no longer returns this sentence.
 * Client tests still use it as a sample reply string.
 */
export const STUB_REPLY =
  "The assistant is not connected to company knowledge yet.";

export const CHAT_ERROR_CODES = [
  "INVALID_JSON",
  "INVALID_CONTENT_TYPE",
  "MESSAGE_REQUIRED",
  "MESSAGE_TOO_LONG",
  "REQUEST_TOO_LARGE",
  "METHOD_NOT_ALLOWED",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
] as const;

export type ChatErrorCode = (typeof CHAT_ERROR_CODES)[number];

/** Codes the request parser can return. The route returns RATE_LIMITED after the IP and session windows. */
export type ChatRequestErrorCode = Exclude<
  ChatErrorCode,
  "RATE_LIMITED" | "INTERNAL_ERROR" | "METHOD_NOT_ALLOWED"
>;

export const CHAT_ERROR_MESSAGES: Record<ChatErrorCode, string> = {
  INVALID_JSON: "Message must be JSON.",
  INVALID_CONTENT_TYPE: "Content-Type must be application/json.",
  MESSAGE_REQUIRED: "Message is required.",
  MESSAGE_TOO_LONG: "Message is too long.",
  REQUEST_TOO_LARGE: "Request body is too large.",
  METHOD_NOT_ALLOWED: "Method not allowed.",
  RATE_LIMITED: "Too many requests. Please try again later.",
  INTERNAL_ERROR: "Something went wrong. Please try again.",
};

export const CHAT_ERROR_STATUS: Record<ChatErrorCode, number> = {
  INVALID_JSON: 400,
  INVALID_CONTENT_TYPE: 415,
  MESSAGE_REQUIRED: 400,
  MESSAGE_TOO_LONG: 400,
  REQUEST_TOO_LARGE: 413,
  METHOD_NOT_ALLOWED: 405,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

export type ChatLeadResult = {
  created: boolean;
  duplicate: boolean;
  /** The server accepted the details. The browser still has to deliver them to Web3Forms. */
  pending?: boolean;
};

export type ChatSuccessResponse = {
  success: true;
  reply: string;
  session?: ChatSessionMeta;
  lead?: ChatLeadResult;
};

export type ChatErrorResponse = {
  success: false;
  error: ChatErrorCode;
  message: string;
};

export type ChatResponse = ChatSuccessResponse | ChatErrorResponse;

export function chatErrorBody(code: ChatErrorCode): ChatErrorResponse {
  return {
    success: false,
    error: code,
    message: CHAT_ERROR_MESSAGES[code],
  };
}
