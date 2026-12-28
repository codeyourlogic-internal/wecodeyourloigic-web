import {
  CHAT_ERROR_CODES,
  CONTACT_PATH,
  SESSION_MESSAGE_LIMIT,
  type ChatErrorCode,
  type ChatLeadResult,
  type ChatSessionMeta,
} from "@/lib/chat/contract";

export type ChatSuccess = { ok: true; reply: string; session?: ChatSessionMeta; lead?: ChatLeadResult };
export type ChatFailure = { ok: false; code: ChatErrorCode | "UNKNOWN" };
export type ChatResult = ChatSuccess | ChatFailure;

/** Must include the trailing slash. next.config.ts sets trailingSlash. */
const CHAT_ENDPOINT = "/api/chat/";

const KNOWN_ERROR_CODES = new Set<string>(CHAT_ERROR_CODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChatErrorCode(value: unknown): value is ChatErrorCode {
  return typeof value === "string" && KNOWN_ERROR_CODES.has(value);
}

function readSession(value: unknown): ChatSessionMeta | undefined {
  if (!isRecord(value)) return undefined;
  if (value.limit !== SESSION_MESSAGE_LIMIT) return undefined;
  if (typeof value.used !== "number" || !Number.isInteger(value.used) || value.used < 0) return undefined;
  if (typeof value.remaining !== "number" || !Number.isInteger(value.remaining) || value.remaining < 0) {
    return undefined;
  }
  if (typeof value.limitReached !== "boolean") return undefined;
  const session: ChatSessionMeta = {
    limit: SESSION_MESSAGE_LIMIT,
    used: value.used,
    remaining: value.remaining,
    limitReached: value.limitReached,
  };
  if (!isRecord(value.contact)) return session;
  if (typeof value.contact.email !== "string" || typeof value.contact.phone !== "string") return session;
  if (value.contact.path !== CONTACT_PATH) return session;
  session.contact = {
    email: value.contact.email,
    phone: value.contact.phone,
    path: CONTACT_PATH,
  };
  return session;
}

function readLead(value: unknown): ChatLeadResult | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.created !== "boolean" || typeof value.duplicate !== "boolean") return undefined;
  return {
    created: value.created,
    duplicate: value.duplicate,
    ...(value.pending === true ? { pending: true } : {}),
  };
}

/** Confirms a chatbot lead after the browser delivered it to Web3Forms. */
export async function confirmChatLead(): Promise<ChatResult> {
  const response = await fetch("/api/chat/lead/", {
    method: "POST",
    headers: { Accept: "application/json" },
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, code: "UNKNOWN" };
  }
  return readResult(payload, response.ok);
}

function readResult(value: unknown, responseOk: boolean): ChatResult {
  if (!isRecord(value)) {
    return { ok: false, code: "UNKNOWN" };
  }

  if (responseOk && value.success === true && typeof value.reply === "string") {
    const session = readSession(value.session);
    const lead = readLead(value.lead);
    return {
      ok: true,
      reply: value.reply,
      ...(session ? { session } : {}),
      ...(lead ? { lead } : {}),
    };
  }

  if (value.success === false && isChatErrorCode(value.error)) {
    return { ok: false, code: value.error };
  }

  return { ok: false, code: "UNKNOWN" };
}

/** Posts one visitor message. Throws on network failure. */
export async function sendChatMessage(message: string): Promise<ChatResult> {
  const response = await fetch(CHAT_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ message }),
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, code: "UNKNOWN" };
  }

  return readResult(payload, response.ok);
}
