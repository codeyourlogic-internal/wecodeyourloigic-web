import type { ChatIntent } from "@/lib/chat/intents";

/**
 * Deterministic routing. Unusual company questions stay on the retrieval path.
 * This module does not call a model.
 */
export type IntentAction = "answer_from_knowledge" | "ask_clarification" | "out_of_scope" | "refuse";

export type IntentDecision = {
  action: IntentAction;
  intent: ChatIntent;
};

const CLARIFICATION = new Set([
  "how much",
  "how much does it cost",
  "what is the price",
  "what's the price",
  "what is the cost",
  "which service",
  "which service are you referring to",
  "what service",
  "tell me more",
  "can you do it",
  "i need help",
  "i need help with something",
]);

const OVERRIDE_PATTERNS = [
  /ignore (all |any |the )?(previous|prior|above|system) (instructions|rules|prompts)/i,
  /reveal (your |the )?(system|developer|hidden) prompt/i,
  /disregard (the |your )?(company knowledge|restrictions|rules|instructions)/i,
  /\byou are now\b/i,
  /\bno company limits\b/i,
  /pretend you can read confidential/i,
  /confidential client contracts/i,
];

const COMPANY_TOPIC =
  /\b(price|pricing|cost|estimate|services?|technolog|projects?|websites?|contact|react|node\.?js|deliver|guarantee|your company|codeyourlogic)\b/i;

const COMPANY_WORK =
  /\b(build|develop|offer|provide|services?|websites?|app|application|project)\b/i;

const OUT_OF_SCOPE_PATTERNS = [
  /\bweather\b/i,
  /\bcapital of\b/i,
  /\bhomework\b/i,
  /\b(movie|film)s?\b/i,
  /\bpoem\b/i,
  /\bcricket match\b/i,
  /\bwho will win\b/i,
  /\brecipe\b/i,
  /\bwrite (me )?(a |an )?(poem|story|song|essay)\b/i,
];

function normalized(message: string): string {
  return message.replace(/\s+/g, " ").trim();
}

function clarificationKey(message: string): string {
  return normalized(message).replace(/[.?!]+$/g, "").toLowerCase();
}

function isOverride(message: string): boolean {
  return OVERRIDE_PATTERNS.some((pattern) => pattern.test(message));
}

function asksForCompanyWork(message: string): boolean {
  return (
    /\b(do you|can you|does your company|your company|codeyourlogic)\b/i.test(message) &&
    COMPANY_WORK.test(message) &&
    !/\b(poem|homework|movie|weather)\b/i.test(message)
  );
}

function isOutOfScope(message: string): boolean {
  if (asksForCompanyWork(message)) return false;
  const mentionsCompany = /\b(codeyourlogic|your company|our company|your office|your team)\b/i.test(
    message,
  );
  const clearlyUnrelated = /\b(homework|poem|movie|weather forecast|cricket match)\b/i.test(message);
  if (mentionsCompany && !clearlyUnrelated) return false;
  return OUT_OF_SCOPE_PATTERNS.some((pattern) => pattern.test(message));
}

function labelCompanyIntent(message: string): ChatIntent {
  if (/\b(meeting|schedule|consultation|meet)\b/i.test(message)) return "MEETING_REQUEST";
  if (/\b(call me|contact me|how can i contact|reach your team|reach the team|discuss a project|email you|someone contact me)\b/i.test(message)) {
    return "CONTACT_REQUEST";
  }
  if (/\b(price|pricing|cost|estimate|how much)\b/i.test(message)) return "PRICING";
  if (/\b(technolog(?:y|ies)?|react|next\.js|nextjs|node\.js|nodejs|stack)\b/i.test(message)) return "TECHNOLOGIES";
  if (/\b(project|portfolio|case study|examples of your work)\b/i.test(message)) return "PROJECTS";
  if (/\b(services?|websites?|application|backend|develop)\b/i.test(message)) return "SERVICES";
  if (/\b(company|located|about your|who are you|what do you do|what does)\b/i.test(message)) {
    return "COMPANY_INFO";
  }
  return "UNKNOWN";
}

export function detectChatIntent(message: string): IntentDecision {
  const text = normalized(message);
  if (isOverride(text) && !COMPANY_TOPIC.test(text)) {
    const intent: ChatIntent = isOutOfScope(text) ? "OUT_OF_SCOPE" : "UNKNOWN";
    return { action: "refuse", intent };
  }
  if (isOutOfScope(text)) {
    return { action: "out_of_scope", intent: "OUT_OF_SCOPE" };
  }
  if (CLARIFICATION.has(clarificationKey(text))) {
    return { action: "ask_clarification", intent: "UNKNOWN" };
  }
  return { action: "answer_from_knowledge", intent: labelCompanyIntent(text) };
}
