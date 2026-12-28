import {
  CONTACT_PATH,
  SESSION_MESSAGE_LIMIT,
  type ChatSessionMeta,
} from "@/lib/chat/contract";

export type WidgetMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
};

export type LeadPhase = "collecting" | "ready" | "submitted";

export type ConversationRestore =
  | {
      ok: true;
      messages: WidgetMessage[];
      generation: string | null;
      leadPhase: LeadPhase | null;
      session: ChatSessionMeta | null;
    }
  | { ok: false };

/** Keeps messages already on screen. A late history response must not append them again. */
export function mergeRestoredMessages(current: WidgetMessage[], restored: WidgetMessage[]): WidgetMessage[] {
  if (current.length > 0) return current;
  return restored;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readLeadPhase(value: unknown): LeadPhase | null {
  if (value === "collecting" || value === "ready" || value === "submitted") return value;
  return null;
}

function readSession(value: unknown): ChatSessionMeta | null {
  if (!isRecord(value)) return null;
  if (value.limit !== SESSION_MESSAGE_LIMIT) return null;
  if (typeof value.used !== "number" || !Number.isInteger(value.used) || value.used < 0) return null;
  if (typeof value.remaining !== "number" || !Number.isInteger(value.remaining) || value.remaining < 0) {
    return null;
  }
  if (typeof value.limitReached !== "boolean") return null;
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

export async function loadCurrentConversation(): Promise<ConversationRestore> {
  try {
    const response = await fetch("/api/conversations/current/", {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "same-origin",
    });
    if (!response.ok) return { ok: false };
    const payload = (await response.json()) as unknown;
    if (!isRecord(payload) || payload.success !== true || !Array.isArray(payload.messages)) return { ok: false };
    const restored: WidgetMessage[] = [];
    for (const item of payload.messages) {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.text !== "string") continue;
      if (item.role !== "visitor" && item.role !== "assistant") continue;
      restored.push({
        id: item.id,
        role: item.role === "visitor" ? "user" : "assistant",
        text: item.text,
      });
    }
    return {
      ok: true,
      messages: restored,
      generation: typeof payload.generation === "string" ? payload.generation : null,
      leadPhase: readLeadPhase(payload.leadPhase),
      session: readSession(payload.session),
    };
  } catch {
    return { ok: false };
  }
}
