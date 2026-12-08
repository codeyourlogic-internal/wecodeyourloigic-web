export type MessageRole = "visitor" | "assistant";

export type StoredConversation = {
  _id: string;
  sessionId: string;
  generation: string;
  messageCount: number;
  startedAt: Date;
  lastMessageAt: Date;
};

export type StoredMessage = {
  _id: string;
  conversationId: string;
  sessionId: string;
  generation: string;
  turnId: string;
  role: MessageRole;
  text: string;
  intent?: string;
  createdAt: Date;
};

export type CurrentConversation = {
  conversationId: string | null;
  generation: string | null;
  messages: Array<{
    id: string;
    role: MessageRole;
    text: string;
    createdAt: string;
  }>;
};
