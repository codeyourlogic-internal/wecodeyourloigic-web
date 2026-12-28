import { NextResponse } from "next/server";
import { LEAD_DUPLICATE, LEAD_FAILURE, LEAD_SUCCESS } from "@/lib/chat/lead-collection";
import { openLeadDraft, readLeadContactSecret } from "@/lib/leads/contact-secret";
import { saveDeliveredChatLead } from "@/lib/leads/submit-chat-lead";
import { activeSessionStore } from "@/lib/chat/session-store";
import { readChatSessionGeneration, readSessionCookie } from "@/lib/chat/session";
import { activeConversationStore } from "@/lib/conversations/store";
import type { ChatSuccessResponse } from "@/lib/chat/contract";

const ALLOW_POST = { Allow: "POST" };

function methodNotAllowed() {
  return NextResponse.json({ success: false }, { status: 405, headers: ALLOW_POST });
}

export function GET() {
  return methodNotAllowed();
}

/** Saves a chatbot lead after the browser has delivered it to Web3Forms. */
export async function POST(request: Request) {
  const sessionId = readSessionCookie(request);
  const secret = readLeadContactSecret();
  if (!sessionId || !secret) {
    return NextResponse.json({ success: true, reply: LEAD_FAILURE } satisfies Pick<ChatSuccessResponse, "success" | "reply">);
  }

  const sessions = activeSessionStore();
  const state = await sessions.readLeadState(sessionId);
  if (state?.phase === "submitted") {
    const body: ChatSuccessResponse = {
      success: true,
      reply: LEAD_DUPLICATE,
      lead: { created: false, duplicate: true },
    };
    return NextResponse.json(body);
  }
  if (state?.phase !== "ready" || !state.draft) {
    return NextResponse.json({ success: true, reply: LEAD_FAILURE });
  }

  let draft;
  try {
    draft = openLeadDraft(state.draft, secret);
  } catch {
    return NextResponse.json({ success: true, reply: LEAD_FAILURE });
  }
  if (!draft.email || !draft.phone) {
    return NextResponse.json({ success: true, reply: LEAD_FAILURE });
  }

  let generation: string | null = null;
  try {
    generation = await readChatSessionGeneration(sessionId);
  } catch {
    return NextResponse.json({ success: true, reply: LEAD_FAILURE });
  }

  const saved = await saveDeliveredChatLead({
    email: draft.email,
    phone: draft.phone,
    sessionId,
    generation,
  });
  if (!saved.ok) {
    return NextResponse.json({ success: true, reply: LEAD_FAILURE });
  }

  await sessions.writeLeadState(sessionId, { phase: "submitted", draft: null });
  const reply = saved.duplicate ? LEAD_DUPLICATE : LEAD_SUCCESS;
  try {
    await activeConversationStore().persistTurn({
      sessionId,
      generation: generation ?? "lead",
      turnId: `lead-${Date.now()}`,
      visitorText: `${draft.email} ${draft.phone}`,
      assistantText: reply,
      intent: "CONTACT_REQUEST",
    });
  } catch {
    // The lead is already saved. A history write failure must not undo that.
  }

  const body: ChatSuccessResponse = {
    success: true,
    reply,
    lead: { created: !saved.duplicate, duplicate: saved.duplicate },
  };
  return NextResponse.json(body);
}
