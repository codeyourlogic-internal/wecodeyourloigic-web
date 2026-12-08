import type { LeadStatus } from "@/lib/chat/lead";

/**
 * Generation on `chat_sessions` is the UUID written by the Phase 10 counter.
 * Pre-chat leads use "0" when that document does not exist.
 * A number would not identify the generation the counter actually stores.
 */
export const PRECHAT_GENERATION = "0";

export type LeadNotification = "sent" | "not_configured" | "failed" | "skipped";

export type StoredLead = {
  _id: string;
  status: LeadStatus;
  name: string;
  email: string;
  emailNormalized: string;
  phone?: string;
  requirement: string;
  requirementNormalized: string;
  sessionId: string;
  generation: string;
  idempotencyKey: string;
  source: "chat";
  createdAt: Date;
  updatedAt: Date;
};

export type LeadSaveResult = {
  lead: StoredLead;
  duplicate: boolean;
  notification: LeadNotification;
};
