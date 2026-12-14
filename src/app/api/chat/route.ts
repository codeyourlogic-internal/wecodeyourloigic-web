import { NextResponse } from "next/server";
import { answerForRouteDetails } from "@/lib/chat/runtime";
import { activeConversationStore } from "@/lib/conversations/store";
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
  sessionLimitMessage,
  sessionMetadata,
} from "@/lib/chat/session";
import { enforceChatRateLimit } from "@/lib/security/rate-limit";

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
      const body: ChatSuccessResponse = {
        success: true,
        reply: sessionLimitMessage(),
        session: sessionMetadata(reservation.used),
      };
      return withSessionCookie(NextResponse.json(body), sessionId, request);
    }

    try {
      const answer = await answerForRouteDetails(parsed.message, {
        sessionId: reservation.sessionId,
        generation: reservation.generation,
      });
      let committed = false;
      try {
        committed = await commitChatSession(reservation);
      } catch (error) {
        logUnexpected(error);
      }
      if (committed) {
        try {
          await activeConversationStore().persistTurn({
            sessionId: reservation.sessionId,
            generation: reservation.generation,
            turnId: reservation.token,
            visitorText: parsed.message,
            assistantText: answer.reply,
            intent: answer.intent,
          });
        } catch (error) {
          logUnexpected(error);
        }
      }
      const body: ChatSuccessResponse = {
        success: true,
        reply: answer.reply,
        session: sessionMetadata(reservation.used),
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
