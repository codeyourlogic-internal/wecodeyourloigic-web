import { NextResponse } from "next/server";
import { MAX_REQUEST_BODY_BYTES } from "@/lib/chat/contract";
import { isJsonContentType } from "@/lib/chat/parse-request";
import { readChatSessionGeneration, readSessionCookie } from "@/lib/chat/session";
import { activeLeadStore, LeadStoreError, type LeadStore } from "@/lib/leads/store";
import { sendLeadNotification } from "@/lib/leads/notify";
import type { LeadNotification, StoredLead } from "@/lib/leads/types";
import { validateLeadInput, type LeadFieldErrors } from "@/lib/leads/validate";
import { enforceLeadRateLimit } from "@/lib/security/rate-limit";

export const LEAD_ERROR_CODES = [
  "INVALID_JSON",
  "INVALID_CONTENT_TYPE",
  "REQUEST_TOO_LARGE",
  "METHOD_NOT_ALLOWED",
  "SESSION_REQUIRED",
  "VALIDATION_FAILED",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
] as const;

export type LeadErrorCode = (typeof LEAD_ERROR_CODES)[number];

export const LEAD_ERROR_MESSAGES: Record<LeadErrorCode, string> = {
  INVALID_JSON: "Message must be JSON.",
  INVALID_CONTENT_TYPE: "Content-Type must be application/json.",
  REQUEST_TOO_LARGE: "Request body is too large.",
  METHOD_NOT_ALLOWED: "Method not allowed.",
  SESSION_REQUIRED: "The chat session cookie was not sent.",
  VALIDATION_FAILED: "The lead could not be accepted.",
  RATE_LIMITED: "Too many requests. Please try again later.",
  INTERNAL_ERROR: "Something went wrong. Please try again.",
};

export const LEAD_ERROR_STATUS: Record<LeadErrorCode, number> = {
  INVALID_JSON: 400,
  INVALID_CONTENT_TYPE: 415,
  REQUEST_TOO_LARGE: 413,
  METHOD_NOT_ALLOWED: 405,
  SESSION_REQUIRED: 401,
  VALIDATION_FAILED: 400,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

export type LeadSuccessBody = {
  success: true;
  leadId: string;
  status: StoredLead["status"];
  duplicate: boolean;
  notification: LeadNotification;
};

export type LeadErrorBody = {
  success: false;
  error: LeadErrorCode;
  message: string;
  fields?: LeadFieldErrors;
};

export function leadErrorBody(code: LeadErrorCode, fields?: LeadFieldErrors): LeadErrorBody {
  return {
    success: false,
    error: code,
    message: LEAD_ERROR_MESSAGES[code],
    ...(fields ? { fields } : {}),
  };
}

type LeadDeps = {
  store: LeadStore;
  readGeneration(sessionId: string): Promise<string | null>;
  notify(lead: StoredLead): Promise<Exclude<LeadNotification, "skipped">>;
};

let notifyOverride: LeadDeps["notify"] | null = null;

export function setLeadNotifierForTests(notify: LeadDeps["notify"] | null): void {
  notifyOverride = notify;
}

function defaultDeps(): LeadDeps {
  return {
    store: activeLeadStore(),
    readGeneration: readChatSessionGeneration,
    notify: notifyOverride ?? ((lead) => sendLeadNotification(lead)),
  };
}

function logLeadFailure(error: unknown): void {
  const name = error instanceof Error ? error.name : "NonError";
  console.error("[leads] unexpected error:", name);
}

async function readJsonRecord(
  request: Request,
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; code: "INVALID_JSON" | "INVALID_CONTENT_TYPE" | "REQUEST_TOO_LARGE" }
> {
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return { ok: false, code: "INVALID_CONTENT_TYPE" };
  }
  const declared = request.headers.get("content-length")?.trim() ?? "";
  if (/^\d+$/.test(declared) && Number(declared) > MAX_REQUEST_BODY_BYTES) {
    return { ok: false, code: "REQUEST_TOO_LARGE" };
  }
  if (!request.body) return { ok: false, code: "INVALID_JSON" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > MAX_REQUEST_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, code: "REQUEST_TOO_LARGE" };
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, code: "INVALID_JSON" };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, code: "INVALID_JSON" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, code: "INVALID_JSON" };
  }
}

export async function saveChatLead(request: Request, deps: LeadDeps = defaultDeps()): Promise<Response> {
  try {
    const parsed = await readJsonRecord(request);
    if (!parsed.ok) {
      return NextResponse.json(leadErrorBody(parsed.code), { status: LEAD_ERROR_STATUS[parsed.code] });
    }

    const sessionId = readSessionCookie(request);
    if (!sessionId) {
      return NextResponse.json(leadErrorBody("SESSION_REQUIRED"), { status: LEAD_ERROR_STATUS.SESSION_REQUIRED });
    }

    const validated = validateLeadInput({
      name: parsed.value.name,
      email: parsed.value.email,
      phone: parsed.value.phone,
      requirement: parsed.value.requirement,
      idempotencyKey: parsed.value.idempotencyKey,
    });
    if (!validated.ok) {
      return NextResponse.json(leadErrorBody("VALIDATION_FAILED", validated.fields), {
        status: LEAD_ERROR_STATUS.VALIDATION_FAILED,
      });
    }

    const gate = await enforceLeadRateLimit(request, sessionId);
    if (gate === "limited") {
      return NextResponse.json(leadErrorBody("RATE_LIMITED"), { status: LEAD_ERROR_STATUS.RATE_LIMITED });
    }
    if (gate === "unavailable") {
      return NextResponse.json(leadErrorBody("INTERNAL_ERROR"), { status: LEAD_ERROR_STATUS.INTERNAL_ERROR });
    }

    let generation: string | null;
    try {
      generation = await deps.readGeneration(sessionId);
    } catch (error) {
      logLeadFailure(error);
      return NextResponse.json(leadErrorBody("INTERNAL_ERROR"), { status: LEAD_ERROR_STATUS.INTERNAL_ERROR });
    }

    let saved;
    try {
      saved = await deps.store.save(validated.value, sessionId, generation);
    } catch (error) {
      logLeadFailure(error);
      return NextResponse.json(leadErrorBody("INTERNAL_ERROR"), { status: LEAD_ERROR_STATUS.INTERNAL_ERROR });
    }

    let notification: LeadNotification = "skipped";
    if (!saved.duplicate) {
      try {
        notification = await deps.notify(saved.lead);
      } catch (error) {
        logLeadFailure(error);
        notification = "failed";
      }
    }

    const body: LeadSuccessBody = {
      success: true,
      leadId: saved.lead._id,
      status: saved.lead.status,
      duplicate: saved.duplicate,
      notification,
    };
    return NextResponse.json(body);
  } catch (error) {
    if (error instanceof LeadStoreError) {
      logLeadFailure(error);
      return NextResponse.json(leadErrorBody("INTERNAL_ERROR"), { status: LEAD_ERROR_STATUS.INTERNAL_ERROR });
    }
    logLeadFailure(error);
    return NextResponse.json(leadErrorBody("INTERNAL_ERROR"), { status: LEAD_ERROR_STATUS.INTERNAL_ERROR });
  }
}
