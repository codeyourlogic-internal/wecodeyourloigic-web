import { SESSION_IDLE_MS } from "@/lib/chat/session-store";
import { readChatSessionSnapshot, readSessionCookie, sessionMetadata } from "@/lib/chat/session";
import type { ChatSessionMeta } from "@/lib/chat/contract";
import { activeConversationStore, type ConversationStore } from "@/lib/conversations/store";
import type { CurrentConversation } from "@/lib/conversations/types";
import type { SessionLeadState, SessionSnapshot } from "@/lib/chat/session-store";

export type ConversationSuccess = {
  success: true;
  leadPhase: SessionLeadState["phase"] | null;
  session: ChatSessionMeta | null;
} & CurrentConversation;

type ConversationDeps = {
  store: ConversationStore;
  readSnapshot(sessionId: string): Promise<SessionSnapshot | null>;
  now?: () => number;
};

function empty(): ConversationSuccess {
  return {
    success: true,
    conversationId: null,
    generation: null,
    messages: [],
    leadPhase: null,
    session: null,
  };
}

export async function readCurrentConversation(
  request: Request,
  deps: ConversationDeps = {
    store: activeConversationStore(),
    readSnapshot: readChatSessionSnapshot,
  },
): Promise<ConversationSuccess> {
  const sessionId = readSessionCookie(request);
  if (!sessionId) return empty();
  const snapshot = await deps.readSnapshot(sessionId);
  if (!snapshot) return empty();
  const now = deps.now ?? Date.now;
  if (now() - snapshot.lastSeen >= SESSION_IDLE_MS) return empty();
  const current = await deps.store.read(sessionId, snapshot.generation);
  return {
    success: true,
    ...current,
    generation: snapshot.generation,
    leadPhase: snapshot.leadPhase,
    session: sessionMetadata(snapshot.used),
  };
}
