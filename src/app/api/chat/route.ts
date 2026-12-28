import { NextResponse } from "next/server";
import { answerForRouteDetails } from "@/lib/chat/runtime";
import {
  appendCollectionReminder,
  continueLeadCollection,
  looksLikeEmailAttempt,
  LEAD_ASK_BOTH,
  LEAD_DUPLICATE,
  LEAD_FAILURE,
  LEAD_LIMIT_ASK,
  LEAD_PENDING,
  LEAD_SUCCESS,
} from "@/lib/chat/lead-collection";
import { directContactKind } from "@/lib/chat/direct-contact";
import { activeConversationStore } from "@/lib/conversations/store";
import { activeSessionStore } from "@/lib/chat/session-store";
import {
  openLeadDraft,
  readLeadContactSecret,
  sealLeadDraft,
  type LeadDraft,
} from "@/lib/leads/contact-secret";
import { chatLeadDeliveryOverridden, prepareChatLead, submitValidatedChatLead } from "@/lib/leads/submit-chat-lead";
import { asksForAnotherVisitorsPrivateData, VISITOR_PRIVACY_REPLY } from "@/lib/chat/visitor-privacy";
import { messageHasContactAttempt } from "@/lib/chat/planner";
import type { ChatLeadResult } from "@/lib/chat/contract";
import {
  chatErrorBody,
  CHAT_ERROR_STATUS,
  type ChatSuccessResponse,
} from "@/lib/chat/contract";
import { parseChatRequest } from "@/lib/chat/parse-request";
import {
  commitChatSession,
  reserveChatSession,
  rollbackChatSession,
  requestUsesSecureCookie,
  sessionCookieHeader,
  sessionIdForRequest,
  sessionMetadata,
  touchChatSession,
} from "@/lib/chat/session";
import { enforceChatRateLimit, enforceLeadRateLimit } from "@/lib/security/rate-limit";

const ALLOW_POST = { Allow: "POST" };

function methodNotAllowed() {
  return NextResponse.json(chatErrorBody("METHOD_NOT_ALLOWED"), {
    status: CHAT_ERROR_STATUS.METHOD_NOT_ALLOWED,
    headers: ALLOW_POST,
  });
}

export function GET() {
  return methodNotAllowed();
}

export function PUT() {
  return methodNotAllowed();
}

export function PATCH() {
  return methodNotAllowed();
}

export function DELETE() {
  return methodNotAllowed();
}

export function HEAD() {
  return methodNotAllowed();
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: ALLOW_POST });
}

function logUnexpected(error: unknown) {
  const name = error instanceof Error ? error.name : "NonError";
  console.error("[chat] unexpected error:", name);
}

function logChat(outcome: string, status: number, started: number) {
  console.info(JSON.stringify({ event: "chat", outcome, status, durationMs: Date.now() - started }));
}

function withSessionCookie(response: NextResponse, sessionId: string, request: Request): NextResponse {
  response.headers.append("Set-Cookie", sessionCookieHeader(sessionId, requestUsesSecureCookie(request)));
  return response;
}

function internalError(sessionId: string, request: Request) {
  return withSessionCookie(
    NextResponse.json(chatErrorBody("INTERNAL_ERROR"), {
      status: CHAT_ERROR_STATUS.INTERNAL_ERROR,
    }),
    sessionId,
    request,
  );
}

export async function POST(request: Request) {
  const started = Date.now();
  try {
    const response = await handleChat(request);
    const outcome =
      response.status === 429 ? "rate_limited" : response.status >= 500 ? "unavailable" : response.status >= 400 ? "rejected" : "ok";
    logChat(outcome, response.status, started);
    return response;
  } catch (error) {
    logUnexpected(error);
    const response = NextResponse.json(chatErrorBody("INTERNAL_ERROR"), {
      status: CHAT_ERROR_STATUS.INTERNAL_ERROR,
    });
    logChat("unavailable", response.status, started);
    return response;
  }
}

/** Genuine contact-detail input. Ordinary questions, including questions about being contacted, stay on the planner path. */
function isContactDetailTurn(message: string): boolean {
  return messageHasContactAttempt(message) || looksLikeEmailAttempt(message);
}

/**
 * Read the collecting draft so an ordinary answer can ask only for the visitor
 * detail that is still missing. Stored email and phone are never returned.
 */
async function collectingDraft(sessionId: string): Promise<LeadDraft | null> {
  const state = await activeSessionStore().readLeadState(sessionId);
  if (state?.phase !== "collecting") return null;
  const secret = readLeadContactSecret();
  let draft: LeadDraft = {};
  if (secret && state.draft) {
    try {
      draft = openLeadDraft(state.draft, secret);
    } catch {
      draft = {};
    }
  }
  return draft;
}

async function persistTurn(input: {
  sessionId: string;
  generation: string;
  turnId: string;
  visitorText: string;
  assistantText: string;
  intent?: string;
}): Promise<void> {
  try {
    await activeConversationStore().persistTurn(input);
  } catch (error) {
    logUnexpected(error);
    console.error("[chat] conversation persist failed");
  }
}

async function finishLeadTurn(
  message: string,
  reservation: { sessionId: string; generation: string; token: string },
  limited: boolean,
  request: Request,
): Promise<{ reply: string; lead?: ChatLeadResult }> {
  const sessions = activeSessionStore();
  const state = await sessions.readLeadState(reservation.sessionId);
  let reply = limited ? LEAD_LIMIT_ASK : LEAD_ASK_BOTH;
  let lead: ChatLeadResult | undefined;

  if (asksForAnotherVisitorsPrivateData(message)) {
    reply = VISITOR_PRIVACY_REPLY;
  } else if (state?.phase === "submitted") {
    // Duplicate acknowledgement is only for an actual contact-detail resubmission.
    reply = isContactDetailTurn(message) ? LEAD_DUPLICATE : LEAD_LIMIT_ASK;
  } else {
    const secret = readLeadContactSecret();
    let draft: LeadDraft = {};
    if (secret && state?.draft) {
      try {
        draft = openLeadDraft(state.draft, secret);
      } catch {
        draft = {};
      }
    }
    const collected = continueLeadCollection(message, draft);
    if (!collected.ready) {
      reply = limited && collected.reply === LEAD_ASK_BOTH ? LEAD_LIMIT_ASK : collected.reply;
      if (secret) {
        await sessions.writeLeadState(reservation.sessionId, {
          phase: "collecting",
          draft: sealLeadDraft(collected.draft, secret),
        });
      }
    } else if (collected.draft.email && collected.draft.phone) {
      const gate = await enforceLeadRateLimit(request, reservation.sessionId);
      if (gate !== "ok") {
        reply = LEAD_FAILURE;
        if (secret) {
          await sessions.writeLeadState(reservation.sessionId, {
            phase: "collecting",
            draft: sealLeadDraft(collected.draft, secret),
          });
        }
      } else if (!chatLeadDeliveryOverridden()) {
        const prepared = await prepareChatLead({
          email: collected.draft.email,
          phone: collected.draft.phone,
          sessionId: reservation.sessionId,
        });
        if (!prepared.ok) {
          reply = LEAD_FAILURE;
          if (secret) {
            await sessions.writeLeadState(reservation.sessionId, {
              phase: "collecting",
              draft: sealLeadDraft(collected.draft, secret),
            });
          }
        } else if (prepared.duplicate) {
          reply = LEAD_DUPLICATE;
          lead = { created: false, duplicate: true };
          await sessions.writeLeadState(reservation.sessionId, { phase: "submitted", draft: null });
        } else if (secret) {
          reply = LEAD_PENDING;
          lead = { created: false, duplicate: false, pending: true };
          await sessions.writeLeadState(reservation.sessionId, {
            phase: "ready",
            draft: sealLeadDraft(collected.draft, secret),
          });
        } else {
          reply = LEAD_FAILURE;
        }
      } else {
        const submitted = await submitValidatedChatLead({
          email: collected.draft.email,
          phone: collected.draft.phone,
          sessionId: reservation.sessionId,
          generation: reservation.generation,
        });
        if (!submitted.ok) {
          reply = LEAD_FAILURE;
          if (secret) {
            await sessions.writeLeadState(reservation.sessionId, {
              phase: "collecting",
              draft: sealLeadDraft(collected.draft, secret),
            });
          }
        } else {
          reply = submitted.duplicate ? LEAD_DUPLICATE : LEAD_SUCCESS;
          lead = { created: !submitted.duplicate, duplicate: submitted.duplicate };
          await sessions.writeLeadState(reservation.sessionId, { phase: "submitted", draft: null });
        }
      }
    }
  }

  return lead ? { reply, lead } : { reply };
}

async function handleChat(request: Request) {
  try {
    const parsed = await parseChatRequest(request);
    if (!parsed.ok) {
      return NextResponse.json(chatErrorBody(parsed.code), {
        status: CHAT_ERROR_STATUS[parsed.code],
      });
    }

    const sessionId = sessionIdForRequest(request);
    const gate = await enforceChatRateLimit(request, sessionId);
    if (gate === "limited") {
      return withSessionCookie(
        NextResponse.json(chatErrorBody("RATE_LIMITED"), { status: CHAT_ERROR_STATUS.RATE_LIMITED }),
        sessionId,
        request,
      );
    }
    if (gate === "unavailable") {
      return internalError(sessionId, request);
    }

    let reservation;
    try {
      reservation = await reserveChatSession(sessionId);
    } catch (error) {
      logUnexpected(error);
      return internalError(sessionId, request);
    }

    if (!reservation.accepted) {
      const limited = await finishLeadTurn(parsed.message, reservation, true, request);
      try {
        await touchChatSession(reservation.sessionId, reservation.generation);
      } catch (error) {
        logUnexpected(error);
      }
      await persistTurn({
        sessionId: reservation.sessionId,
        generation: reservation.generation,
        turnId: reservation.token,
        visitorText: parsed.message,
        assistantText: limited.reply,
        intent: "CONTACT_REQUEST",
      });
      const body: ChatSuccessResponse = {
        success: true,
        reply: limited.reply,
        session: sessionMetadata(reservation.used),
        ...(limited.lead ? { lead: limited.lead } : {}),
      };
      return withSessionCookie(NextResponse.json(body), sessionId, request);
    }

    try {
      const leadState = await activeSessionStore().readLeadState(reservation.sessionId);
      const leadPhase = leadState?.phase ?? null;
      const collectingLead = leadPhase === "collecting" || leadPhase === "ready";
      const contactAttempt = isContactDetailTurn(parsed.message);
      const submittedResubmit = leadPhase === "submitted" && contactAttempt;
      if ((collectingLead && contactAttempt) || submittedResubmit) {
        const collected = await finishLeadTurn(parsed.message, reservation, false, request);
        let committed = false;
        try {
          committed = await commitChatSession(reservation);
        } catch (error) {
          logUnexpected(error);
        }
        if (committed) {
          await persistTurn({
            sessionId: reservation.sessionId,
            generation: reservation.generation,
            turnId: reservation.token,
            visitorText: parsed.message,
            assistantText: collected.reply,
            intent: "CONTACT_REQUEST",
          });
        }
        const body: ChatSuccessResponse = {
          success: true,
          reply: collected.reply,
          session: sessionMetadata(reservation.used),
          ...(collected.lead ? { lead: collected.lead } : {}),
        };
        return withSessionCookie(NextResponse.json(body), sessionId, request);
      }

      const answer = await answerForRouteDetails(parsed.message, {
        sessionId: reservation.sessionId,
        generation: reservation.generation,
        leadPhase,
      });
      let reply = answer.reply;
      let lead: ChatLeadResult | undefined;
      const atLimit = reservation.used >= sessionMetadata(reservation.used).limit;
      const submitted = leadPhase === "submitted";
      if (!submitted && (answer.collectLead || atLimit)) {
        const collected = await finishLeadTurn(
          parsed.message,
          reservation,
          atLimit && !answer.collectLead,
          request,
        );
        if (!answer.collectLead || answer.leadAskOnly) {
          reply = answer.collectLead ? collected.reply : `${answer.reply} ${collected.reply}`;
        } else {
          const serviceText = answer.reply.endsWith(LEAD_ASK_BOTH)
            ? answer.reply.slice(0, -LEAD_ASK_BOTH.length).trim()
            : answer.reply;
          reply = serviceText ? `${serviceText} ${collected.reply}` : collected.reply;
        }
        lead = collected.lead;
      } else if (leadPhase === "collecting" && reply !== VISITOR_PRIVACY_REPLY) {
        const draft = await collectingDraft(reservation.sessionId);
        if (draft) {
          reply = appendCollectionReminder(reply, draft, directContactKind(parsed.message) !== null);
        }
      }
      let committed = false;
      try {
        committed = await commitChatSession(reservation);
      } catch (error) {
        logUnexpected(error);
      }
      if (committed) {
        await persistTurn({
          sessionId: reservation.sessionId,
          generation: reservation.generation,
          turnId: reservation.token,
          visitorText: parsed.message,
          assistantText: reply,
          intent: answer.intent,
        });
      }
      const body: ChatSuccessResponse = {
        success: true,
        reply,
        session: sessionMetadata(reservation.used),
        ...(lead ? { lead } : {}),
      };
      return withSessionCookie(NextResponse.json(body), sessionId, request);
    } catch (error) {
      try {
        await rollbackChatSession(reservation);
      } catch (rollbackError) {
        logUnexpected(rollbackError);
      }
      logUnexpected(error);
      return internalError(sessionId, request);
    }
  } catch (error) {
    logUnexpected(error);
    return NextResponse.json(chatErrorBody("INTERNAL_ERROR"), {
      status: CHAT_ERROR_STATUS.INTERNAL_ERROR,
    });
  }
}
