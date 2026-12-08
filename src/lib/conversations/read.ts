import { readChatSessionGeneration, readSessionCookie } from "@/lib/chat/session";
import { activeConversationStore, type ConversationStore } from "@/lib/conversations/store";
import type { CurrentConversation } from "@/lib/conversations/types";

export type ConversationSuccess = {
  success: true;
} & CurrentConversation;

type ConversationDeps = {
  store: ConversationStore;
  readGeneration(sessionId: string): Promise<string | null>;
};

function empty(): ConversationSuccess {
  return { success: true, conversationId: null, generation: null, messages: [] };
}

export async function readCurrentConversation(
  request: Request,
  deps: ConversationDeps = {
    store: activeConversationStore(),
    readGeneration: readChatSessionGeneration,
  },
): Promise<ConversationSuccess> {
  const sessionId = readSessionCookie(request);
  if (!sessionId) return empty();
  const generation = await deps.readGeneration(sessionId);
  if (!generation) return empty();
  const current = await deps.store.read(sessionId, generation);
  return { success: true, ...current };
}
