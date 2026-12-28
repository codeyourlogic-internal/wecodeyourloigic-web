import { randomUUID } from "node:crypto";
import { companyInfo } from "@/data/site";
import {
  CONTACT_PATH,
  SESSION_MESSAGE_LIMIT,
  type ChatSessionMeta,
} from "@/lib/chat/contract";
import {
  activeSessionStore,
  type ReservedSession,
  type SessionMutation,
} from "@/lib/chat/session-store";

export const CHAT_SESSION_COOKIE = "__Host-cyl_chat";
/**
 * HTTP development only. A `__Host-` cookie must be `Secure`, and
 * `http://localhost` does not store `Secure` cookies. Production never uses this name.
 */
export const CHAT_SESSION_COOKIE_DEV = "cyl_chat";

const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Production is always secure. Development is secure only for an HTTPS request. */
export function requestUsesSecureCookie(request: Request): boolean {
  if (process.env.NODE_ENV === "production") return true;
  const forwarded = request.headers.get("x-forwarded-proto");
  if (forwarded) return forwarded.split(",")[0]?.trim().toLowerCase() === "https";
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

function acceptedCookieNames(request: Request): string[] {
  if (process.env.NODE_ENV === "production") return [CHAT_SESSION_COOKIE];
  return requestUsesSecureCookie(request)
    ? [CHAT_SESSION_COOKIE, CHAT_SESSION_COOKIE_DEV]
    : [CHAT_SESSION_COOKIE_DEV, CHAT_SESSION_COOKIE];
}

export function readSessionCookie(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const allowed = new Set(acceptedCookieNames(request));
  const found = new Map<string, string>();
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf("=");
    if (separator === -1) continue;
    const name = trimmed.slice(0, separator);
    if (!allowed.has(name)) continue;
    const value = trimmed.slice(separator + 1);
    if (SESSION_ID.test(value)) found.set(name, value);
  }
  for (const name of acceptedCookieNames(request)) {
    const value = found.get(name);
    if (value) return value;
  }
  return null;
}

export function sessionIdForRequest(request: Request): string {
  return readSessionCookie(request) ?? randomUUID();
}

export function sessionCookieHeader(sessionId: string, secure = process.env.NODE_ENV === "production"): string {
  const useSecure = process.env.NODE_ENV === "production" ? true : secure;
  const name = useSecure ? CHAT_SESSION_COOKIE : CHAT_SESSION_COOKIE_DEV;
  return `${name}=${sessionId}; Path=/; HttpOnly${useSecure ? "; Secure" : ""}; SameSite=Lax`;
}

export function sessionMetadata(used: number): ChatSessionMeta {
  const limitReached = used >= SESSION_MESSAGE_LIMIT;
  return {
    limit: SESSION_MESSAGE_LIMIT,
    used,
    remaining: Math.max(0, SESSION_MESSAGE_LIMIT - used),
    limitReached,
    ...(limitReached
      ? {
          contact: {
            email: companyInfo.email,
            phone: companyInfo.phone,
            path: CONTACT_PATH,
          },
        }
      : {}),
  };
}

export function sessionLimitMessage(): string {
  return "This chat has reached its limit. Please share your email address and phone number so our team can contact you.";
}

export function reserveChatSession(sessionId: string): Promise<ReservedSession> {
  return activeSessionStore().reserve(sessionId);
}

export function commitChatSession(input: SessionMutation): Promise<boolean> {
  return activeSessionStore().commit(input);
}

export function rollbackChatSession(input: SessionMutation): Promise<boolean> {
  return activeSessionStore().rollback(input);
}

/** Reads the stored generation. A missing document stays missing and does not change the counter. */
export function readChatSessionGeneration(sessionId: string): Promise<string | null> {
  return activeSessionStore().readGeneration(sessionId);
}

export function readChatSessionSnapshot(sessionId: string) {
  return activeSessionStore().readSnapshot(sessionId);
}

export function touchChatSession(sessionId: string, generation: string) {
  return activeSessionStore().touchLastSeen(sessionId, generation);
}
