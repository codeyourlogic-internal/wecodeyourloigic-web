
export const CHAT_INTENTS = [
  "COMPANY_INFO",
  "SERVICES",
  "TECHNOLOGIES",
  "PROJECTS",
  "PRICING",
  "CONTACT_REQUEST",
  "MEETING_REQUEST",
  "OUT_OF_SCOPE",
  "UNKNOWN",
] as const;

export type ChatIntent = (typeof CHAT_INTENTS)[number];

/** Optional details a later classifier may copy out of the visitor's words. */
export type ChatEntities = {
  personName?: string;
  email?: string;
  phone?: string;
  service?: string;
  technology?: string;
  projectName?: string;
};

/**
 * Result of intent handling.
 * `confidence` is optional and, when a model supplies it, is a number from 0 to 1.
 */
export type IntentResult = {
  intent: ChatIntent;
  confidence?: number;
  entities?: ChatEntities;
};
